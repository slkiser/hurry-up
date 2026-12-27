import test from 'node:test';
import assert from 'node:assert/strict';
import { syncBuiltinESMExports } from 'node:module';
import fs, { rmSync, writeFileSync, appendFileSync, symlinkSync, renameSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { Controller } from '../integrations/common.mjs';
import {
  claudeProvider,
  claudeTranscript,
  codexTranscript,
  readTranscript,
  syncTranscript,
  transcriptVersion
} from '../integrations/transcript.mjs';
import { decodeRollout } from '../integrations/codex-rollout.mjs';
import { hook } from '../integrations/hooks.mjs';
import { startCodexChild } from '../integrations/codex-lifecycle.mjs';
import { snapshot, total } from '../src/pricing.mjs';
import { privateTemp } from './private-temp.mjs';

const user = (turn = 'turn', uuid = 'u') => ({
  type: 'user',
  uuid,
  promptId: turn,
  sessionId: 'root',
  version: '2.1.222',
  message: { role: 'user', content: 'private user text' }
});
const assistant = (request = 'r1', call = 'control', model = 'one', extra = {}) => ({
  type: 'assistant',
  uuid: `a-${request}-${call}`,
  parentUuid: 'u',
  sessionId: 'root',
  version: '2.1.222',
  message: {
    id: request,
    model,
    stop_reason: 'tool_use',
    content: [{ type: 'tool_use', id: call }],
    usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, ...extra }
  }
});
const append = (path, ...records) => appendFileSync(path, records.map(v => JSON.stringify(v) + '\n').join(''));
function setup(t, host = 'claude') {
  const dir = privateTemp('hurryup-transcript ');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const c = new Controller({
    version: 1,
    installationId: 'test',
    host,
    hostVersion: host === 'claude' ? '2.1.222' : '0.147.0',
    payloadHash: 'build',
    directory: dir,
    runtimeDirectory: join(dir, 'runtime'),
    activation: 'both',
    config: {},
    capabilities: { steer: true, usage: true, children: true }
  });
  const data = { anthropic: { models: { one: { cost: { input: 1, output: 2 } }, two: { cost: { input: 3, output: 4 } } } } };
  c.price = async (provider, model) => {
    try {
      return snapshot(data, provider, model, '2026-09-22T00:00:00.000Z');
    } catch {
      return null;
    }
  };
  const b = c.receive('root', 'turn', 'HURRYUP $5');
  const path = join(dir, 'native.jsonl');
  return { c, b, path };
}
test('Claude native transcript accounts interpretation, duplicate content blocks, actual model switches and later terminal usage', async t => {
  const { c, b, path } = setup(t);
  append(path, user(), assistant(), assistant('r1', 'second-tool'));
  await syncTranscript(c, b, { hook_event_name: 'PreToolUse', tool_use_id: 'control', transcript_path: path }, { env: {} });

  let state = c.runtime.read(b.root),
    cost = total(state.ledger, state.expected);
  assert.equal(cost.known, true);
  assert.equal(cost.amount, '140000');
  assert.equal(Object.keys(state.ledger).length, 1);
  append(path, assistant('r2', 'work', 'two'));
  await syncTranscript(c, b, { hook_event_name: 'PreToolUse', tool_use_id: 'work', transcript_path: path }, { env: {} });
  await syncTranscript(c, b, { hook_event_name: 'PreToolUse', tool_use_id: 'work', transcript_path: path }, { env: {} });
  state = c.runtime.read(b.root);
  cost = total(state.ledger, state.expected);
  assert.equal(cost.amount, '520000');
  assert.equal(cost.known, true);
  const last = assistant('r3', 'unused');
  last.message.stop_reason = 'end_turn';
  last.message.content = [{ type: 'text', text: 'done' }];
  append(path, last);
  await syncTranscript(c, b, { hook_event_name: 'Stop', last_assistant_message: 'done', transcript_path: path }, { env: {} });
  state = c.runtime.read(b.root);
  assert.equal(total(state.ledger, state.expected).amount, '660000');
  assert.equal(total(state.ledger, state.expected).known, true);
});
test("any Claude hook consumes its trusted transcript: the root's first priced usage supplies the missing cost price", async t => {
  const { c, b, path } = setup(t);
  // Force the standard route without depending on the test runner's provider environment.
  const saved = process.env.ANTHROPIC_BASE_URL;
  delete process.env.ANTHROPIC_BASE_URL;
  t.after(() => {
    if (saved !== undefined) process.env.ANTHROPIC_BASE_URL = saved;
  });
  append(path, user(), assistant());
  await hook(c, {
    hook_event_name: 'PreToolUse',
    session_id: 'root',
    prompt_id: 'turn',
    tool_use_id: 'control',
    tool_name: 'Bash',
    tool_input: {},
    transcript_path: path
  });
  assert.equal(c.runtime.read(b.root).price.model, 'one');
  assert.equal(c.runtime.read(b.root).issues.length, 0);
});
test('late or partial transcript is unknown, then reconciles without resetting or double charging', async t => {
  const { c, b, path } = setup(t);
  append(path, user());
  await syncTranscript(c, b, { hook_event_name: 'PreToolUse', tool_use_id: 'control', transcript_path: path }, { env: {} });

  assert.equal(total(c.runtime.read(b.root).ledger, c.runtime.read(b.root).expected).known, false);
  const line = JSON.stringify(assistant());
  appendFileSync(path, line.slice(0, 40));
  assert.equal(readTranscript(path).records.length, 1);
  appendFileSync(path, line.slice(40) + '\n');
  await syncTranscript(c, b, { hook_event_name: 'PreToolUse', tool_use_id: 'control', transcript_path: path }, { env: {} });
  assert.equal(total(c.runtime.read(b.root).ledger, c.runtime.read(b.root).expected).known, true);
});
test('a reported failed attempt is never free: once the budget is priced it is estimated from host context beside the exact response', async t => {
  const { c, b, path } = setup(t);
  append(path, user(), { type: 'system', subtype: 'api_error', uuid: 'error', parentUuid: 'u', sessionId: 'root' }, assistant());
  await syncTranscript(
    c,
    b,
    { hook_event_name: 'PreToolUse', prompt_id: 'turn', tool_use_id: 'control', transcript_path: path },
    { env: {} }
  );
  const state = c.runtime.read(b.root),
    cost = total(state.ledger, state.expected);
  assert.equal(cost.known, true);
  assert.equal(cost.approximate, true);
  assert.ok(BigInt(cost.amount) > 140000n, 'the failed attempt adds an estimate to the exact response');
  assert.ok(Object.values(state.ledger).some(e => e.observation.basis === 'approximate' && e.observation.source === 'host-counts'));
});
test('Claude parsing excludes unrelated user turns, binds child file identities, and rejects unpriced usage categories', t => {
  const { b } = setup(t);
  let result = claudeTranscript(
    [user('older'), assistant(), user(), assistant('current', 'call', 'one', { server_tool_use: { web_search_requests: 1 } })],
    b,
    ['turn'],
    'anthropic'
  );
  assert.equal(result.observations.length, 1);
  assert.equal(result.observations[0].final, false);
  const child = { ...b, agent: 'child', parent: 'root' };
  result = claudeTranscript([user(), assistant(), { ...assistant('child-request'), agentId: 'child' }], child, [], 'anthropic');
  assert.equal(result.observations.length, 1);
  assert.equal(claudeProvider({}), 'anthropic');
  assert.match(claudeProvider({ ANTHROPIC_BASE_URL: 'https://example.invalid' }), /^endpoint-[a-f0-9]{64}$/);
});
test('Codex cumulative records deduplicate notifications and are labeled approximate host counts', t => {
  const { b } = setup(t, 'codex');
  const tokens = n => ({
    input_tokens: n,
    cached_input_tokens: 0,
    cache_write_input_tokens: 0,
    output_tokens: 2,
    reasoning_output_tokens: 0
  });
  const usage = {
    type: 'event_msg',
    payload: { type: 'token_count', info: { total_token_usage: tokens(100), last_token_usage: tokens(100) } }
  };
  const rows = [
    { type: 'session_meta', payload: { id: 'root', cli_version: '0.147.0', model_provider: 'anthropic' } },
    { type: 'turn_context', payload: { turn_id: 'turn', model: 'one' } },
    { type: 'response_item', payload: { type: 'function_call', call_id: 'call' } },
    usage,
    usage
  ];
  const result = codexTranscript(rows, b, ['turn']);
  assert.equal(result.observations.length, 1);
  assert.equal(result.observations[0].tokens.input, 100);
  assert.deepEqual(result.unknown, []);
  assert.equal(result.observations[0].basis, 'approximate');
  assert.equal(result.observations[0].source, 'host-counts');
  assert.equal(result.observations[0].revision, 0);
  assert.equal(result.observations[0].modelVerified, false);
  const failed = codexTranscript([...rows, { type: 'event_msg', payload: { type: 'error' } }], b, ['turn']);
  assert.equal(failed.unknown.length, 1);
  assert.match(failed.unknown[0], /^attempt:/);
  // Read by what the rollout holds, not by its version: a rollout without per-response records is read from token_count.
  for (const version of ['0.155.0', '0.161.0', 'dev']) {
    rows[0].payload.cli_version = version;
    assert.deepEqual(
      codexTranscript(rows, b, ['turn']).observations.map(o => o.tokens.input),
      [100],
      version
    );
  }
  rows[0].payload.id = 'other';
  assert.throws(() => codexTranscript(rows, b, ['turn']), /does not match this participant/);
});
test('Codex 0.157.0 counts one approximate observation per recorded response of this thread and turn, never copied parent usage', t => {
  // Shapes from tagged Codex 0.157.0 rollout_payload.rs (TokenUsageRecord) and spawn.rs (records are never copied into a fork).
  const { b } = setup(t, 'codex');
  const tokens = n => ({
    input_tokens: n,
    cached_input_tokens: 10,
    cache_write_input_tokens: 0,
    output_tokens: 2,
    reasoning_output_tokens: 1
  });
  const record = (response, turn = 'turn', thread = 'root', n = 100) => ({
    type: 'token_usage_record',
    payload: {
      thread_id: thread,
      turn_id: turn,
      session_id: 'root',
      root_turn_id: turn,
      response_id: response,
      usage: tokens(n),
      turn_token_usage: tokens(n),
      thread_token_usage: tokens(n)
    }
  });
  const plus = (a, b) => Object.fromEntries(Object.keys(a).map(k => [k, a[k] + b[k]]));
  const count = (total, last = total) => ({
    type: 'event_msg',
    payload: { type: 'token_count', info: { total_token_usage: total, last_token_usage: last } }
  });
  const cumulative = count(tokens(999));
  // resp-2's count is not written yet (it follows the tools that response called).
  const before = [
    { type: 'session_meta', payload: { id: 'root', cli_version: '0.157.0', model_provider: 'anthropic' } },
    { type: 'turn_context', payload: { turn_id: 'turn', model: 'one' } },
    { type: 'response_item', payload: { type: 'function_call', call_id: 'call' } },
    record('resp-1'),
    count(tokens(100)),
    record('resp-2', 'turn', 'root', 50),
    record('foreign', 'turn', 'parent-thread', 7000),
    record('earlier', 'old-turn')
  ];
  // Or resp-2 was a remote compaction's response, whose record is in the rollout and no count ever adds.
  const rows = [...before, { type: 'compacted', payload: { message: '', compaction_response_id: 'resp-2' } }];
  const result = codexTranscript(rows, b, ['turn']);
  assert.deepEqual(
    result.observations.map(o => o.tokens.input),
    [100, 50]
  );
  assert.deepEqual(result.unknown, []);
  assert.equal(new Set(result.observations.map(o => o.activity)).size, 2);
  assert.equal(result.observations[0].basis, 'approximate');
  assert.equal(result.observations[0].modelVerified, false);
  assert.equal(result.observations[0].model, 'one');
  // Response + tool call + origin, then its own response.
  assert.equal(result.observations[0].covers.length, 3);
  assert.equal(result.observations[1].covers.length, 1);
  // resp-2's count adds nothing more; a count with usage no waiting record has may be a record's response: unknown, never dropped.
  assert.deepEqual(
    codexTranscript([...before, count(plus(tokens(100), tokens(50)), tokens(50))], b, ['turn']).observations.map(o => o.tokens.input),
    [100, 50]
  );
  const mismatched = codexTranscript([...before, count(plus(tokens(100), tokens(999)), tokens(999))], b, ['turn']);
  assert.deepEqual([mismatched.observations.length, mismatched.unknown.length], [2, 1]);
  assert.match(mismatched.unknown[0], /^aggregate:/);
  // A compaction without its own record, and a malformed record, stay explicit unknowns for an estimate.
  const unrecorded = codexTranscript([...rows, { type: 'compacted', payload: { message: '' } }], b, ['turn']);
  assert.equal(unrecorded.unknown.length, 1);
  assert.match(unrecorded.unknown[0], /^attempt:/);
  const bad = record('resp-3');
  delete bad.payload.usage.output_tokens;
  const malformed = codexTranscript([...rows, bad], b, ['turn']);
  assert.equal(malformed.observations.length, 2);
  assert.match(malformed.unknown[0], /^aggregate:/);
  // The same activity identity is stable across re-reads, so a later hook does not double count a response.
  assert.deepEqual(
    codexTranscript(rows, b, ['turn']).observations.map(o => o.activity),
    result.observations.map(o => o.activity)
  );
  // A forked helper's rollout starts with its parent's copied history (turns, token counts, compactions, errors; never records),
  // read from the first row naming a turn of its own: the one it started in, or one of its own records.
  const fork = version => ({
    type: 'session_meta',
    payload: {
      id: 'child',
      forked_from_id: 'root',
      ...(version === '0.166.0' ? { attached_thread: true } : {}),
      cli_version: version,
      model_provider: 'anthropic'
    }
  });
  const started = { ...b, agent: 'child', parent: 'root', turn: 'child-turn' },
    attached = { ...started, turn: 'attached' };
  const copied = [
    ...rows.slice(1),
    { type: 'event_msg', payload: { type: 'error' } },
    { type: 'event_msg', payload: { type: 'turn_aborted' } }
  ];
  const own = [
    { type: 'turn_context', payload: { turn_id: 'child-turn', model: 'one' } },
    { type: 'response_item', payload: { type: 'function_call', call_id: 'child-call' } }
  ];
  for (const version of ['0.147.0', '0.157.0', '0.160.0', '0.166.0', '0.160.0+vendor.1', '0.161.0-alpha.1', '1.0.0', 'dev', undefined]) {
    for (const child of [started, attached]) {
      const before = codexTranscript([fork(version), ...copied, own[0]], child, []);
      assert.deepEqual([before.observations, before.unknown], [[], []], `${version}: nothing of its own yet`);
      const after = codexTranscript(
        [fork(version), ...copied, ...own, record('child-1', 'child-turn', 'child', 30), count(tokens(30))],
        child,
        []
      );
      assert.deepEqual([after.observations.map(o => o.tokens.input), after.unknown], [[30], []], `${version}, after its first record`);
    }
    // A version that writes no records: the helper's own counts, once its first turn is known.
    const counted = [
      fork(version),
      ...copied,
      ...own,
      {
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { ...tokens(130), cached_input_tokens: 20, output_tokens: 4, reasoning_output_tokens: 2 },
            last_token_usage: tokens(30)
          }
        }
      }
    ];
    assert.deepEqual(
      codexTranscript(counted, started, []).observations.map(o => o.tokens.input),
      [30],
      version
    );
    assert.deepEqual(
      codexTranscript(counted, attached, [], 'child-turn').observations.map(o => o.tokens.input),
      [30],
      version
    );
    assert.equal(codexTranscript(counted, attached, []).found, false, version);
  }
  // Its own errors and compactions are still unknown attempts.
  assert.equal(
    codexTranscript(
      [
        fork('0.160.0'),
        ...copied,
        ...own,
        { type: 'compacted', payload: { message: '' } },
        { type: 'event_msg', payload: { type: 'error' } }
      ],
      started,
      []
    ).unknown.length,
    2
  );
  // A thread that is not a fork has no copied history: before its first record its token_count rows are its own.
  assert.deepEqual(
    codexTranscript([rows[0], rows[1], cumulative], b, ['turn']).observations.map(o => o.tokens.input),
    [999]
  );
});
test("a Codex helper counts each of its responses once, in every turn, whichever turn's hook reads its file", t => {
  // Shapes from pinned Codex 0.166.0 rollouts: each turn's task_started, then its token_usage_record rows. A helper belongs to the
  // request whose spawn made it for its whole life (codex-lifecycle.mjs), so its file is read whole, the same from any turn.
  const { b } = setup(t, 'codex');
  const tokens = n => ({
    input_tokens: n,
    cached_input_tokens: 0,
    cache_write_input_tokens: 0,
    output_tokens: 1,
    reasoning_output_tokens: 0
  });
  const turn = id => ({ type: 'event_msg', payload: { type: 'task_started', turn_id: id } });
  const record = (response, id, n) => ({
    type: 'token_usage_record',
    payload: { thread_id: 'child', turn_id: id, response_id: response, usage: tokens(n) }
  });
  for (const forked of [false, true]) {
    const meta = {
      type: 'session_meta',
      payload: { id: 'child', cli_version: '0.166.0', model_provider: 'openai', ...(forked ? { forked_from_id: 'root' } : {}) }
    };
    const rows = [
      meta,
      turn('first'),
      record('r1', 'first', 40),
      turn('second'),
      record('r2', 'second', 30),
      turn('third'),
      record('r3', 'third', 20)
    ];
    const helper = { ...b, agent: 'child', parent: 'root', turn: 'first' },
      read = binding => codexTranscript(rows, binding, []).observations.map(o => [o.activity, o.tokens.input]);
    assert.deepEqual(
      read(helper).map(([, n]) => n),
      [40, 30, 20]
    );
    for (const at of ['second', 'third'])
      assert.deepEqual(read({ ...helper, turn: at }), read(helper), `read at its ${at} turn: the same responses, the same identities`);
  }
});
test("a Codex helper's turn another request started counts nothing for the helper's request, also with counts and no records", t => {
  // A helper's later turn names, in its task_started, the root turn it descends from (root_turn_id); one another request's root
  // turn started is that request's work (codex-lifecycle.mjs), and none of its usage is the helper's request's.
  const { b } = setup(t, 'codex');
  const tokens = n => ({
    input_tokens: n,
    cached_input_tokens: 0,
    cache_write_input_tokens: 0,
    output_tokens: 1,
    reasoning_output_tokens: 0
  });
  const turn = (id, root) => ({
    type: 'event_msg',
    payload: {
      type: 'task_started',
      turn_id: id,
      turn_attribution: { turn_id: id, parent_turn_id: root, root_turn_id: root },
      root_turn_id: root
    }
  });
  const record = (response, id, n) => ({
    type: 'token_usage_record',
    payload: { thread_id: 'child', turn_id: id, response_id: response, usage: tokens(n) }
  });
  const zero = () => Object.fromEntries(Object.keys(tokens(0)).map(k => [k, 0]));
  let total = zero();
  const count = n => {
    total = Object.fromEntries(Object.entries(total).map(([k, v]) => [k, v + tokens(n)[k]]));
    return { type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: total, last_token_usage: tokens(n) } } };
  };
  const meta = { type: 'session_meta', payload: { id: 'child', cli_version: '0.166.0', model_provider: 'openai' } };
  const helper = { ...b, agent: 'child', parent: 'root', turn: 'first' },
    other = { root: { turn: 'other-root' } };
  const elsewhere = (id, root) => (root === 'other-root' ? other : null);
  for (const recorded of [true, false]) {
    total = zero();
    const rows = [
      meta,
      turn('first', 'own-root'),
      ...(recorded ? [record('r1', 'first', 40)] : []),
      count(40),
      turn('second', 'other-root'),
      ...(recorded ? [record('r2', 'second', 30)] : []),
      count(30),
      { type: 'event_msg', payload: { type: 'turn_aborted', turn_id: 'second' } },
      turn('third', 'own-root'),
      ...(recorded ? [record('r3', 'third', 20)] : []),
      count(20)
    ];
    const read = codexTranscript(rows, helper, [], null, elsewhere);
    assert.deepEqual(
      read.observations.map(o => o.tokens.input),
      [40, 20],
      `${recorded ? 'records' : 'counts'}: the helper's own turns only`
    );
    assert.deepEqual(read.unknown, [], "the other request's interrupted attempt is not the helper's");
    assert.deepEqual([...read.elsewhere], [['second', other]], 'the turn is named for the request that started it');
  }
});
test('Codex 0.166.0 reasoning context flags and attached metadata preserve per-response spend', t => {
  // Tagged protocol.rs adds last_usage_includes_reasoning and session_meta.attached_thread;
  // a recomputed context count changes last usage without increasing the spending total.
  const { b } = setup(t, 'codex');
  const usage = n => ({
    input_tokens: n,
    cached_input_tokens: 0,
    cache_write_input_tokens: 0,
    output_tokens: 10,
    reasoning_output_tokens: 6,
    total_tokens: n + 10
  });
  const rows = [
    {
      type: 'session_meta',
      payload: { id: 'root', session_id: 'root', cli_version: '0.166.0', model_provider: 'anthropic', attached_thread: false }
    },
    { type: 'turn_context', payload: { turn_id: 'turn', model: 'one' } },
    { type: 'dynamic_tools_updated', payload: { thread_id: 'root', tools: [] } },
    { type: 'token_usage_record', payload: { thread_id: 'root', turn_id: 'turn', response_id: 'r1', usage: usage(100) } },
    {
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: { total_token_usage: usage(100), last_token_usage: usage(100), last_usage_includes_reasoning: false }
      }
    },
    {
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: usage(100),
          last_token_usage: { ...usage(0), output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 500 },
          last_usage_includes_reasoning: true
        }
      }
    },
    { type: 'token_usage_record', payload: { thread_id: 'root', turn_id: 'turn', response_id: 'r2', usage: usage(200) } },
    {
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: { ...usage(300), output_tokens: 20, reasoning_output_tokens: 12, total_tokens: 320 },
          last_token_usage: usage(200),
          last_usage_includes_reasoning: true
        }
      }
    }
  ];
  const result = codexTranscript(rows, b, ['turn']);
  assert.deepEqual(
    result.observations.map(o => [o.tokens.input, o.tokens.output, o.tokens.reasoning]),
    [
      [100, 10, 6],
      [200, 10, 6]
    ]
  );
  assert.deepEqual(result.unknown, []);
});
test('distinct 64-bit transcript file IDs cannot share tool coverage when creation times match', async t => {
  const { c, b, path } = setup(t);
  append(path, user(), assistant());
  // NTFS can preserve the creation time on replacement. These adjacent file IDs round to the same Number.
  let fileId = 2n ** 54n;
  const lstat = fs.lstatSync;
  const fstat = fs.fstatSync;
  const originalId = lstat(path, { bigint: true }).ino;
  const identify = (stat, options) => {
    if (stat.ino === (options?.bigint ? originalId : Number(originalId))) stat.ino = options?.bigint ? fileId : Number(fileId);
    return stat;
  };
  fs.lstatSync = (file, options) => (file === path ? identify(lstat(file, options), options) : lstat(file, options));
  fs.fstatSync = (fd, options) => identify(fstat(fd, options), options);
  syncBuiltinESMExports();
  t.after(() => {
    fs.lstatSync = lstat;
    fs.fstatSync = fstat;
    syncBuiltinESMExports();
  });
  const input = { hook_event_name: 'PreToolUse', tool_use_id: 'control', transcript_path: path };
  const known = async () => {
    await syncTranscript(c, b, input, { env: {} });
    const { ledger, expected } = c.runtime.read(b.root);
    return total(ledger, expected).known;
  };
  assert.equal(await known(), true);
  assert.equal(await known(), true);
  fileId++;
  assert.equal(await known(), false);
  assert.equal(c.event(b, { id: 'rounded-id-refusal', type: 'boundary', work: 'task' }).allow, false);
});

test('a replaced native transcript cannot reuse an already satisfied tool coverage marker', async t => {
  const { c, b, path } = setup(t);
  append(path, user(), assistant());
  const input = { hook_event_name: 'PreToolUse', tool_use_id: 'control', transcript_path: path };
  await syncTranscript(c, b, input, { env: {} });
  renameSync(path, `${path}.original`);
  append(path, user(), assistant());
  await syncTranscript(c, b, input, { env: {} });
  const state = c.runtime.read(b.root);
  assert.equal(total(state.ledger, state.expected).known, false);
  assert.equal(c.event(b, { id: 'replacement-refusal', type: 'boundary', work: 'task' }).allow, false);
});
test('Codex observations never charge selected-model pricing as verified response-model pricing', async t => {
  const { c, b } = setup(t, 'codex');
  await c.usage(b, {
    activity: 'selected-model-only',
    provider: 'anthropic',
    model: 'one',
    modelVerified: false,
    tokens: { input: 100, output: 20, cache_read: 0, cache_write: 0, reasoning: 0, input_audio: 0, output_audio: 0 },
    semantics: { inputIncludesCache: true, outputIncludesReasoning: true, inputIncludesAudio: false, outputIncludesAudio: false }
  });

  const state = c.runtime.read(b.root);
  assert.equal(state.ledger['selected-model-only'].priced, null);
  assert.equal(state.ledger['selected-model-only'].observation.modelVerified, false);
  assert.equal(total(state.ledger, state.expected).known, false);
});
test('transcript reader rejects a FIFO without waiting for a writer', { skip: process.platform === 'win32' }, t => {
  const { path } = setup(t);
  execFileSync('mkfifo', [path]);
  assert.equal(transcriptVersion(path), null);
  assert.throws(() => readTranscript(path), /special|bounded regular file/);
});
test('transcript reader refuses symlinks and does not persist prompt content in public observations', async t => {
  const { c, b, path } = setup(t);
  append(path, user(), assistant());
  const link = `${path}.link`;
  symlinkSync(path, link);
  assert.throws(() => readTranscript(link));
  assert.equal(transcriptVersion(link), null);
  await syncTranscript(c, b, { hook_event_name: 'PreToolUse', tool_use_id: 'control', transcript_path: path }, { env: {} });
  const { readFileSync } = await import('node:fs');
  const observations = readFileSync(join(c.install.runtimeDirectory, 'observations.jsonl'), 'utf8');
  assert.ok(!observations.includes('private user text'));
  assert.ok(!observations.includes(path));
});

test('Codex accounting drops ordinal-bearing content after root session metadata', t => {
  const { path } = setup(t, 'codex');
  const meta = rollout.meta('root', '0.166.0');
  append(
    path,
    meta,
    { ordinal: 1, type: 'event_msg', payload: { type: 'agent_message' } },
    { ordinal: 2, type: 'response_item', payload: { type: 'reasoning' } }
  );
  assert.deepEqual(readTranscript(path, 'codex-accounting').records, [meta, null, null]);
});

test('Claude accounting strips progress data while preserving accounting fields and top-level usage rows', t => {
  const { path } = setup(t);
  const progress = {
    type: 'progress',
    subtype: 'tool',
    sessionId: 'root',
    agentId: 'child',
    uuid: 'bridge',
    parentUuid: 'u',
    promptId: 'prompt',
    isApiErrorMessage: false,
    isAbortedMidStream: true,
    isSynthetic: false,
    isVirtual: false
  };
  const bulky = { ...progress, data: 'x'.repeat(4096) };
  const metered = { ...bulky, usage: { input_tokens: 42 } };
  append(path, bulky, metered);
  assert.deepEqual(readTranscript(path, 'claude-accounting').records, [progress, metered]);
});

test('Codex accounting parses every row and preserves fork, tool, attempt and aggregate indices', t => {
  const { b, path } = setup(t, 'codex');
  const event = (type, extra) => ({ type: 'event_msg', payload: { type, ...extra } });
  const item = type => ({
    timestamp: '2026-08-01T01:02:03Z',
    ordinal: 7,
    id: 'item',
    ...event('item_completed', { item: { text: 'x'.repeat(500), type } })
  });
  const ignored = [
    item('AgentMessage'),
    ...['agent_message', 'agent_reasoning', 'user_message', 'exec_command_begin', 'exec_command_end', 'exec_command_output_delta'].map(
      type => event(type)
    ),
    ...['reasoning', 'message', 'custom_tool_call_output', 'function_call_output'].map(type => ({
      type: 'response_item',
      payload: { type }
    }))
  ];
  const kept = [
    item('SubAgentActivity'),
    { ordinal: 8, ...event('thread_settings_applied', { thread_id: 'root' }) },
    event('task_started', { turn_id: 'turn' }),
    rollout.turn('turn'),
    rollout.call('call'),
    rollout.record('root', 'turn', 'r1', usage(100)),
    rollout.count(usage(100)),
    event('future_event'),
    { type: 'future_record', payload: { type: 'message' } },
    { payload: { type: 'reasoning' }, type: 'response_item' },
    { type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'other' } },
    event('error'),
    { type: 'token_usage_record', payload: {} }
  ];
  const meta = rollout.meta('root', '0.166.0');
  meta.payload.subagent_history_start_ordinal = 8;
  append(path, meta, ...ignored, ...kept);
  const full = readTranscript(path),
    filtered = readTranscript(path, 'codex-accounting');
  assert.deepEqual(full.records, [meta, ...ignored, ...kept]);
  assert.deepEqual(filtered, {
    ...full,
    records: [meta, ...ignored.map(() => null), ...kept.map((row, index) => (index === 9 ? null : row))]
  });
  const helper = { ...b, parent: 'parent' };
  const result = codexTranscript(filtered.records, helper, []);
  assert.deepEqual(result, codexTranscript(full.records, helper, []));
  assert.equal(result.observations.length, 1);
  assert.deepEqual(result.unknown, ['attempt:23', 'aggregate:24']);
});

test('Claude accounting keeps usage, ancestry, fork boundaries, revisions and gap indices', t => {
  const { b, path } = setup(t);
  const ignored = ['attachment', 'progress', 'file-history-snapshot', 'api-request-shape', 'api-request-blob'].map(type => ({
    parentUuid: null,
    isSidechain: false,
    type,
    data: 'x'.repeat(500)
  }));
  const kept = [
    { type: 'attachment', data: 'x'.repeat(500), sessionId: 'root', message: { usage: { input_tokens: 42 } } },
    { type: 'assistant_message', sessionId: 'root', message: { usage: { input_tokens: 1 } } },
    { type: 'future_record' },
    { type: 'progress', sessionId: 'root', isAbortedMidStream: true },
    { type: 'progress', sessionId: 'root', uuid: 'bridge', parentUuid: 'u' },
    user('another', 'v'),
    { ...assistant(), parentUuid: 'bridge' }
  ];
  append(path, user(), ...ignored, ...kept);
  const full = readTranscript(path),
    filtered = readTranscript(path, 'claude-accounting');
  assert.deepEqual(filtered, { ...full, records: [user(), ...ignored.map(() => null), ...kept] });
  const parse = records => claudeTranscript(records, b, ['turn'], 'anthropic');
  const result = parse(filtered.records);
  assert.deepEqual(result, parse(full.records));
  assert.equal(result.observations[0].revision, 13);
  assert.deepEqual(result.unknown, ['row:6', 'row:7', 'attempt:9']);

  const child = { ...b, parent: 'root', agent: 'fork' };
  const directive = {
    ...user(),
    agentId: 'fork',
    message: { content: [{ type: 'text', text: '<fork-boilerplate>x</fork-boilerplate>' }] }
  };
  append(path, { type: 'fork-context-ref', agentId: 'fork' }, ignored[0], directive, ignored[1], { ...assistant(), agentId: 'fork' });
  const fork = filter => claudeTranscript(readTranscript(path, filter).records, child, [], 'anthropic');
  assert.deepEqual(fork('claude-accounting'), fork());
  assert.equal(fork('claude-accounting').observations[0].revision, 18);
});

test('accounting reads only complete JSONL rows and rejects damaged records and excess lines', t => {
  const { path } = setup(t);
  for (const filter of [null, 'claude-accounting', 'codex-accounting']) {
    const partial = '{"type":"event_msg","payload":{"type":"item_completed","item":{}';
    writeFileSync(path, '\n\r\n{"text":"✅"}\r\n' + partial);
    const snapshot = readTranscript(path, filter);
    assert.equal(snapshot.size, fs.statSync(path).size);
    assert.deepEqual(snapshot.records, [{ text: '✅' }]);
    appendFileSync(path, '\n');
    assert.throws(() => readTranscript(path, filter), SyntaxError);
    writeFileSync(path, '{"type":"progress","data":}\n');
    assert.throws(() => readTranscript(path, filter), SyntaxError);
    writeFileSync(path, '\n'.repeat(100000) + '{}');
    assert.deepEqual(readTranscript(path, filter).records, []);
    appendFileSync(path, '\n');
    assert.throws(() => readTranscript(path, filter), /supported record count/);
  }
});

test('accounting carries split UTF-8 and validates large skipped rows before dropping them', t => {
  const { path } = setup(t);
  const prefix = '{"text":"',
    text = 'x'.repeat(256 * 1024 - prefix.length - 1) + '😀';
  writeFileSync(path, prefix + text + '"}\r\n');
  const data = 'x'.repeat(2 * 1024 * 1024);
  append(
    path,
    { type: 'response_item', payload: { type: 'reasoning', data } },
    { type: 'event_msg', payload: { type: 'item_completed', data, item: { type: 'SubAgentActivity' } } }
  );
  appendFileSync(path, '{"unfinished":"');
  const decode = Buffer.prototype.toString;
  let large = 0;
  t.mock.method(Buffer.prototype, 'toString', function (encoding, start, end) {
    if (encoding === 'utf8' && (end ?? this.length) - (start ?? 0) >= data.length) large++;
    return decode.call(this, encoding, start, end);
  });
  const { records, size } = readTranscript(path, 'codex-accounting');
  assert.equal(large, 2);
  assert.equal(size, fs.statSync(path).size);
  assert.equal(records.length, 3);
  assert.equal(records[0].text, text);
  assert.equal(records[1], null);
  assert.equal(records[2].payload.item.type, 'SubAgentActivity');
  writeFileSync(path, '');
  append(path, { type: 'api-request-blob', data }, { type: 'api-request-blob', data, usage: {} });
  const claude = readTranscript(path, 'claude-accounting').records;
  assert.equal(large, 4);
  assert.equal(claude[0], null);
  assert.deepEqual(claude[1].usage, {});
});

test('accounting rejects malformed, torn and concatenated rows even when they are discardable content', t => {
  const { path } = setup(t);
  const malformed = `{"type":"progress","data":"${'x'.repeat(512)}",}`;
  for (const filter of [null, 'codex-accounting', 'claude-accounting']) {
    writeFileSync(path, malformed + '\n');
    assert.throws(() => readTranscript(path, filter), SyntaxError);
  }
  const billing = {
    type: 'event_msg',
    payload: { type: 'token_count', info: { total_token_usage: usage(2), last_token_usage: usage(2) } }
  };
  writeFileSync(path, JSON.stringify(billing) + JSON.stringify(billing) + '\n');
  assert.throws(() => readTranscript(path, 'codex-accounting'), SyntaxError);
  const forkRef = { type: 'fork-context-ref', agentId: 'fork' };
  writeFileSync(path, JSON.stringify(forkRef) + JSON.stringify(forkRef) + '\n');
  assert.throws(() => readTranscript(path, 'claude-accounting'), SyntaxError);
});

test('duplicate type keys use native JSON.parse semantics at both row sizes', t => {
  const { path } = setup(t);
  const smallKeep = '{"type":"progress","type":"future_record","data":"x"}';
  const largeKeep = `{"type":"progress","type":"future_record","data":"${'x'.repeat(512)}"}`;
  for (const row of [smallKeep, largeKeep]) {
    writeFileSync(path, row + '\n');
    assert.deepEqual(readTranscript(path, 'claude-accounting').records, [
      { type: 'future_record', data: row === largeKeep ? 'x'.repeat(512) : 'x' }
    ]);
  }
  const smallDrop = '{"type":"future_record","type":"progress","data":"x"}';
  const largeDrop = `{"type":"future_record","type":"progress","data":"${'x'.repeat(512)}"}`;
  for (const row of [smallDrop, largeDrop]) {
    writeFileSync(path, row + '\n');
    assert.deepEqual(readTranscript(path, 'claude-accounting').records, [null]);
  }
});

test('Codex fork decoding stays identical when an earlier skipped row shares the history boundary ordinal', t => {
  const { b, path } = setup(t, 'codex');
  const earlier = { ordinal: 8, type: 'event_msg', payload: { type: 'agent_message', text: 'copied content' } };
  const meta = rollout.meta('child', '0.166.0', true);
  meta.payload.attached_thread = 'root';
  meta.payload.subagent_history_start_ordinal = 8;
  const rows = [
    earlier,
    meta,
    { ...earlier, payload: { type: 'agent_reasoning' } },
    { ordinal: 8, type: 'event_msg', payload: { type: 'thread_settings_applied', thread_id: 'child' } },
    { type: 'event_msg', payload: { type: 'task_started', turn_id: 'child-turn', root_turn_id: 'turn' } },
    rollout.turn('child-turn'),
    rollout.record('child', 'child-turn', 'response', usage(4)),
    rollout.count(usage(4))
  ];
  write(path, rows);
  const full = readTranscript(path),
    filtered = readTranscript(path, 'codex-accounting');
  assert.equal(filtered.records[0].payload.type, 'agent_message');
  assert.deepEqual(filtered.records[2], rows[2]);
  const child = { ...b, agent: 'child', session: 'child', parent: 'root', turn: 'attached' };
  const view = records => {
    const rollout = decodeRollout(records, 'child');
    return { meta: rollout.meta, last: rollout.last, ownTurns: rollout.ownTurns, turn: rollout.turn('child-turn') };
  };
  assert.deepEqual(view(filtered.records), view(full.records));
  assert.deepEqual(codexTranscript(filtered.records, child, []), codexTranscript(full.records, child, []));
  const elsewhere = (turn, root) => (root === 'turn' ? b : null);
  const parse = records => codexTranscript(records, child, [], 'child-turn', elsewhere);
  const result = parse(filtered.records);
  assert.deepEqual(result, parse(full.records));
  assert.equal(result.elsewhere.get('child-turn'), b);
});

test('transcriptVersion reads only the last 64 KiB when it contains a string version', t => {
  const { path } = setup(t);
  append(path, { version: 'old', text: 'x'.repeat(128 * 1024) }, { version: 'latest' }, { version: 42 });
  const read = fs.readSync,
    reads = [];
  fs.readSync = (fd, buffer, offset, length, position) => {
    reads.push([position, length]);
    return read(fd, buffer, offset, length, position);
  };
  syncBuiltinESMExports();
  t.after(() => {
    fs.readSync = read;
    syncBuiltinESMExports();
  });
  assert.equal(transcriptVersion(path), 'latest');
  assert.deepEqual(reads, [[fs.statSync(path).size - 64 * 1024, 64 * 1024]]);
});

test('transcriptVersion reaches the first row across several chunks and empty lines', t => {
  const { path } = setup(t);
  append(path, { version: 'earlier' }, { text: 'x'.repeat(140 * 1024) });
  appendFileSync(path, '\n');
  assert.equal(transcriptVersion(path), 'earlier');
});

test('transcriptVersion decodes a version split inside a UTF-8 character', t => {
  const { path } = setup(t);
  // The final chunk starts with the last two bytes of the four-byte emoji.
  const suffix = '","text":"' + 'x'.repeat(64 * 1024 - 15) + '"}\n';
  assert.equal(Buffer.byteLength(suffix), 64 * 1024 - 2);
  writeFileSync(path, '{"version":"😀' + suffix);
  assert.equal(transcriptVersion(path), '😀');
});

test('transcriptVersion ignores the unterminated last row even when it is valid JSON', t => {
  const { path } = setup(t);
  append(path, { version: 'earlier' });
  appendFileSync(path, JSON.stringify({ version: 'partial', text: 'x'.repeat(70 * 1024) }));
  assert.equal(transcriptVersion(path), 'earlier');
  writeFileSync(path, '{"version":"partial"');
  assert.equal(transcriptVersion(path), null);
});

test('transcriptVersion returns null for missing files, damaged rows and oversized transcripts', t => {
  const { path } = setup(t);
  assert.equal(transcriptVersion(path), null);
  append(path, { version: 'valid' });
  appendFileSync(path, '{malformed\n');
  assert.equal(transcriptVersion(path), null);
  fs.truncateSync(path, 32 * 1024 * 1024);
  appendFileSync(path, '\n{"version":"too large"}\n');
  assert.equal(transcriptVersion(path), null);
});

test('Claude usage Hurry Up cannot read is never counted as zero: another row type with usage, or a count in a field it does not know', () => {
  const b = { root: { session: 'root' }, agent: 'root', parent: null },
    base = assistant();
  // The fields Claude Code 2.1.281 writes are read.
  base.message.usage = {
    ...base.message.usage,
    cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
    output_tokens_details: { thinking_tokens: 3 },
    server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
    iterations: [],
    service_tier: 'standard',
    inference_geo: 'us',
    speed: 'standard'
  };
  assert.equal(claudeTranscript([user(), base], b, ['turn'], 'anthropic').observations[0].final, true);
  for (const usage of [
    { output_audio_tokens: 2000000 },
    { output_tokens_details: { thinking_tokens: 3, audio_tokens: 5 } },
    { cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_24h_input_tokens: 9 } }
  ]) {
    const row = assistant();
    row.message.usage = { ...row.message.usage, ...usage };
    assert.equal(claudeTranscript([user(), row], b, ['turn'], 'anthropic').observations[0].final, false, JSON.stringify(usage));
  }
  const renamed = { ...assistant(), type: 'assistant_message' };
  assert.deepEqual(claudeTranscript([user(), renamed], b, ['turn'], 'anthropic').unknown, [`row:${renamed.uuid ?? 1}`]);
});
test('a Codex usage record whose thread or turn cannot be read leaves its usage unknown', t => {
  const { b } = setup(t, 'codex');
  const tokens = { input_tokens: 5, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0 };
  const rows = [
    { type: 'session_meta', payload: { id: 'root', cli_version: '0.161.0', model_provider: 'anthropic' } },
    { type: 'turn_context', payload: { turn_id: 'turn', model: 'one' } },
    { type: 'token_usage_record', payload: { threadId: 'root', turn_id: 'turn', response_id: 'r1', usage: tokens } }
  ];
  assert.deepEqual(codexTranscript(rows, b, ['turn']).unknown, ['aggregate:2']);
});
// Shapes from tagged Codex 0.157.0: a response's token_usage_record is written before the token_count that adds it to the running
// total (turn.rs, session/mod.rs), and a fork copies its parent's token counts and compactions but not its records (spawn.rs).
const usage = (input, output = 0) => ({
  input_tokens: input,
  cached_input_tokens: 0,
  cache_write_input_tokens: 0,
  output_tokens: output,
  reasoning_output_tokens: 0
});
const rollout = {
  meta: (id, version, fork = false) => ({
    type: 'session_meta',
    payload: { id, cli_version: version, model_provider: 'anthropic', ...(fork ? { forked_from_id: 'root' } : {}) }
  }),
  turn: id => ({ type: 'turn_context', payload: { turn_id: id, model: 'one' } }),
  call: id => ({ type: 'response_item', payload: { type: 'function_call', call_id: id } }),
  count: (total, last = total) => ({
    type: 'event_msg',
    payload: { type: 'token_count', info: { total_token_usage: total, last_token_usage: last } }
  }),
  record: (thread, turn, response, counts) => ({
    type: 'token_usage_record',
    payload: { thread_id: thread, turn_id: turn, response_id: response, usage: counts }
  })
};
const write = (path, rows) => writeFileSync(path, rows.map(r => JSON.stringify(r) + '\n').join(''));
const spent = (c, b) => {
  const state = c.runtime.read(b.root);
  return total(state.ledger, state.expected);
};
test('a forked Codex helper is charged only its own usage, from its start to its first response, whatever its version', async t => {
  for (const version of ['0.157.0', '0.160.0+vendor.1', '0.161.0-alpha.1', '1.0.0']) {
    const { c, b, path } = setup(t, 'codex');
    await c.select(b, { provider: 'anthropic', model: 'one' });
    write(path, [
      rollout.meta('root', version),
      rollout.turn('turn'),
      rollout.call('work'),
      rollout.record('root', 'turn', 'parent-response', usage(100, 600000)),
      rollout.count(usage(100, 600000))
    ]);
    await syncTranscript(c, b, { hook_event_name: 'PreToolUse', tool_use_id: 'work', transcript_path: path }, { env: {} });
    const parent = spent(c, b).amount,
      child = c.attach(b, 'child', 'child-turn'),
      file = `${path}.child`;
    // Copied from the parent: its turn, its token count, a compaction and an error.
    const copied = [
      rollout.meta('child', version, true),
      rollout.turn('turn'),
      rollout.count(usage(100, 600000)),
      { type: 'compacted', payload: { message: '' } },
      { type: 'event_msg', payload: { type: 'error' } }
    ];
    write(file, copied);
    await syncTranscript(c, child, { hook_event_name: 'SubagentStart', transcript_path: file }, { env: {} });
    assert.equal(spent(c, b).amount, parent, version);
    write(file, [
      ...copied,
      rollout.turn('child-turn'),
      rollout.call('child-work'),
      rollout.record('child', 'child-turn', 'child-response', usage(100, 20)),
      rollout.count(usage(100, 20))
    ]);
    await syncTranscript(c, child, { hook_event_name: 'PreToolUse', tool_use_id: 'child-work', transcript_path: file }, { env: {} });
    assert.deepEqual([spent(c, b).amount, spent(c, b).known], [String(BigInt(parent) + 140000n), true], version);
    assert.equal(c.event(b, { id: `check:${version}`, type: 'boundary', work: 'task' }).allow, true, version);
  }
});
test('a Codex turn without records is read from the running total: a newer rollout resumed by an older Codex', async t => {
  const { c, b, path } = setup(t, 'codex');
  await c.select(b, { provider: 'anthropic', model: 'one' });
  write(path, [
    rollout.meta('root', '0.160.0'),
    rollout.turn('old-turn'),
    rollout.record('root', 'old-turn', 'old-response', usage(100)),
    rollout.count(usage(100)),
    rollout.turn('turn'),
    rollout.call('work'),
    rollout.count(usage(2000100), usage(2000000))
  ]);
  await syncTranscript(c, b, { hook_event_name: 'PreToolUse', tool_use_id: 'work', transcript_path: path }, { env: {} });
  assert.deepEqual([spent(c, b).amount, spent(c, b).known], ['2000000000', true]);
});
test('a Codex count no record covers is read from the running total, also where the total restarts with it', async t => {
  const { c, b, path } = setup(t, 'codex');
  await c.select(b, { provider: 'anthropic', model: 'one' });
  const child = c.attach(b, 'child', 'child-turn');
  // The helper's running total restarts at its first response.
  const rows = [
    rollout.meta('child', '0.161.0', true),
    rollout.turn('turn'),
    rollout.count(usage(100)),
    rollout.turn('child-turn'),
    rollout.call('child-work'),
    rollout.count(usage(2000000))
  ];
  write(path, rows);
  await syncTranscript(c, child, { hook_event_name: 'PreToolUse', tool_use_id: 'child-work', transcript_path: path }, { env: {} });
  assert.deepEqual([spent(c, b).amount, spent(c, b).known], ['2000000000', true]);
});
test('a Codex context-window reset adds no usage and does not shift which count each record covers', () => {
  const b = { root: { session: 'root' }, agent: 'root', parent: null },
    zero = usage(0);
  const rows = [
    rollout.meta('root', '0.157.0'),
    rollout.turn('turn'),
    rollout.record('root', 'turn', 'r1', usage(100)),
    rollout.count(usage(100)),
    rollout.count(zero, zero),
    rollout.record('root', 'turn', 'r2', usage(50)),
    rollout.count(usage(50))
  ];
  const parsed = codexTranscript(rows, b, ['turn']);
  assert.deepEqual([parsed.observations.map(o => o.tokens.input), parsed.unknown], [[100, 50], []]);
});
test('a Codex count is matched to its own record by usage: a count no record has is read from the running total, never dropped', async t => {
  const { c, b, path } = setup(t, 'codex');
  await c.select(b, { provider: 'anthropic', model: 'one' });
  write(path, [
    rollout.meta('root', '0.161.0'),
    rollout.turn('turn'),
    rollout.call('work1'),
    rollout.count(usage(3000000)),
    rollout.call('work2'),
    rollout.record('root', 'turn', 'r2', usage(50)),
    rollout.count(usage(3000050), usage(50))
  ]);
  await syncTranscript(c, b, { hook_event_name: 'PreToolUse', tool_use_id: 'work2', transcript_path: path }, { env: {} });
  assert.deepEqual([spent(c, b).amount, spent(c, b).known], ['3000050000', true]);
});
test("no later Codex row changes what an earlier observation covers, across the request's turns, with records or without", async t => {
  const { c, b, path } = setup(t, 'codex');
  await c.select(b, { provider: 'anthropic', model: 'one' });
  const conflicts = () => Object.values(c.runtime.read(b.root).ledger).filter(e => e.conflict).length;
  write(path, [
    rollout.meta('root', '0.161.0'),
    rollout.turn('turn'),
    rollout.call('work1'),
    rollout.count(usage(100)),
    rollout.call('work2'),
    rollout.count(usage(150), usage(50))
  ]);
  await syncTranscript(c, b, { hook_event_name: 'PreToolUse', tool_use_id: 'work2', transcript_path: path }, { env: {} });
  // The request goes on in a turn the host started, with records: one read before its count, then after.
  const next = c.continueRoot('root', 'turn2');
  append(path, rollout.turn('turn2'), rollout.call('work3'), rollout.record('root', 'turn2', 'r3', usage(25)));
  await syncTranscript(c, next, { hook_event_name: 'PreToolUse', tool_use_id: 'work3', transcript_path: path }, { env: {} });
  append(
    path,
    rollout.count(usage(175), usage(25)),
    rollout.call('work4'),
    rollout.record('root', 'turn2', 'r4', usage(10)),
    rollout.count(usage(185), usage(10))
  );
  await syncTranscript(c, next, { hook_event_name: 'PreToolUse', tool_use_id: 'work4', transcript_path: path }, { env: {} });
  assert.deepEqual([spent(c, b).amount, spent(c, b).known, conflicts()], ['185000', true, 0]);
  assert.equal(c.event(next, { id: 'later-rows', type: 'boundary', work: 'task' }).allow, true);
});
test("a Codex running total is read with every record: a record with another response's usage, or a total that grows by more than its response", async t => {
  // Count-only usage, then a remote compaction's record with the same usage: two responses, not one.
  const { c, b, path } = setup(t, 'codex');
  await c.select(b, { provider: 'anthropic', model: 'one' });
  write(path, [
    rollout.meta('root', '0.161.0'),
    rollout.turn('turn'),
    rollout.call('work1'),
    rollout.count(usage(1000000)),
    rollout.record('root', 'turn', 'compaction', usage(1000000)),
    { type: 'compacted', payload: { message: '', compaction_response_id: 'compaction' } },
    rollout.count(usage(1000000), usage(0)),
    rollout.call('work2'),
    rollout.record('root', 'turn', 'r2', usage(50)),
    rollout.count(usage(1000050), usage(50))
  ]);
  await syncTranscript(c, b, { hook_event_name: 'PreToolUse', tool_use_id: 'work2', transcript_path: path }, { env: {} });
  assert.deepEqual([spent(c, b).amount, spent(c, b).known], ['2000050000', true]);
  // A count whose last usage is its record's, while the total grows by more: the rest is unknown.
  const grown = codexTranscript(
    [
      rollout.meta('root', '0.161.0'),
      rollout.turn('turn'),
      rollout.record('root', 'turn', 'r1', usage(100)),
      rollout.count(usage(100)),
      rollout.record('root', 'turn', 'r2', usage(50)),
      rollout.count(usage(3000050), usage(50))
    ],
    { root: { session: 'root' }, agent: 'root', parent: null },
    ['turn']
  );
  assert.deepEqual([grown.observations.map(o => o.tokens.input), grown.unknown.length], [[100, 50], 1]);
  // A record matches one count: a later count with the same usage and no record of its own is another response.
  const again = codexTranscript(
    [
      rollout.meta('root', '0.161.0'),
      rollout.turn('turn'),
      rollout.record('root', 'turn', 'r1', usage(100)),
      rollout.count(usage(100)),
      rollout.count(usage(200), usage(100))
    ],
    { root: { session: 'root' }, agent: 'root', parent: null },
    ['turn']
  );
  assert.deepEqual([again.observations.map(o => o.tokens.input), again.unknown], [[100, 100], []]);
});
test("a Codex turn aborted after a response is estimated from that response's host-stored context, not left unknown", async t => {
  const { c, b, path } = setup(t, 'codex');
  await c.select(b, { provider: 'anthropic', model: 'one' });
  write(path, [
    rollout.meta('root', '0.161.0'),
    rollout.turn('turn'),
    rollout.call('work'),
    rollout.record('root', 'turn', 'r1', usage(100)),
    rollout.count(usage(100)),
    { type: 'event_msg', payload: { type: 'turn_aborted' } }
  ]);
  await syncTranscript(c, b, { hook_event_name: 'PostToolUse', tool_use_id: 'work', transcript_path: path }, { env: {} });
  assert.deepEqual([spent(c, b).amount, spent(c, b).known, spent(c, b).approximate], ['200000', true, true]);
  // So is one inside T3 Code, where the model is remembered for the CLI process that read it.
  const inside = setup(t, 'codex');
  inside.c.t3Found = { pid: 4242, args: 'codex app-server' };
  await inside.c.select(inside.b, { provider: 'anthropic', model: 'one' });
  write(inside.path, [
    rollout.meta('root', '0.161.0'),
    rollout.turn('turn'),
    rollout.call('work'),
    rollout.record('root', 'turn', 'r1', usage(100)),
    rollout.count(usage(100)),
    { type: 'event_msg', payload: { type: 'turn_aborted' } }
  ]);
  await syncTranscript(
    inside.c,
    inside.b,
    { hook_event_name: 'PostToolUse', tool_use_id: 'work', transcript_path: inside.path },
    { env: {} }
  );
  assert.deepEqual([spent(inside.c, inside.b).amount, spent(inside.c, inside.b).known], ['200000', true]);
  // A new process T3 starts with another model keeps it: usage an earlier process's hook read names that process's model.
  inside.c.t3Found = { ...inside.c.t3Found, args: 'codex app-server --model two' };
  await inside.c.select(inside.b, { provider: 'anthropic', model: 'two' });
  await syncTranscript(
    inside.c,
    inside.b,
    { hook_event_name: 'PostToolUse', tool_use_id: 'work', transcript_path: inside.path },
    { env: {} }
  );
  assert.deepEqual(inside.c.selectedModel(inside.b), { provider: 'anthropic', model: 'two' });
  // Usage of the hook's own turn names the model the process runs; usage of another turn, or a hook that names none, does not.
  for (const [hookTurn, expected] of [
    ['turn', 'two'],
    ['next', 'one'],
    [undefined, 'one']
  ]) {
    const s = setup(t, 'codex');
    s.c.t3Found = { pid: 4242, args: 'codex app-server' };
    await s.c.select(s.b, { provider: 'anthropic', model: 'one' });
    write(s.path, [
      rollout.meta('root', '0.161.0'),
      { type: 'turn_context', payload: { turn_id: 'turn', model: 'two' } },
      rollout.call('work'),
      rollout.record('root', 'turn', 'r1', usage(100)),
      rollout.count(usage(100))
    ]);
    await syncTranscript(
      s.c,
      s.b,
      { hook_event_name: 'PostToolUse', ...(hookTurn ? { turn_id: hookTurn } : {}), tool_use_id: 'work', transcript_path: s.path },
      { env: {} }
    );
    assert.deepEqual(s.c.selectedModel(s.b), { provider: 'anthropic', model: expected }, String(hookTurn));
  }
});
test("a Codex remote compaction's record, which no count adds, is counted once and leaves the turn's other records matched", () => {
  // Codex 0.157.0 compact_remote_v2.rs: the compaction's record, its compacted history, then a count with an unchanged total.
  const b = { root: { session: 'root' }, agent: 'root', parent: null };
  const rows = [
    rollout.meta('root', '0.157.0'),
    rollout.turn('turn'),
    rollout.call('work1'),
    rollout.record('root', 'turn', 'r1', usage(100)),
    rollout.count(usage(100)),
    rollout.record('root', 'turn', 'compaction', usage(40)),
    { type: 'compacted', payload: { message: '', compaction_response_id: 'compaction' } },
    rollout.count(usage(100), usage(0)),
    rollout.call('work2'),
    rollout.record('root', 'turn', 'r2', usage(50)),
    rollout.count(usage(150), usage(50))
  ];
  const parsed = codexTranscript(rows, b, ['turn']);
  assert.deepEqual([parsed.observations.map(o => o.tokens.input), parsed.unknown], [[100, 40, 50], []]);
  // Nor does its record explain a later turn's growth, also once an interrupt ended its turn: a response with the same usage
  // whose count an interrupt cut off is unknown.
  const aborted = { type: 'event_msg', payload: { type: 'turn_aborted' } };
  const later = codexTranscript(
    [
      ...rows,
      aborted,
      rollout.turn('cut'),
      rollout.call('cut-work'),
      aborted,
      rollout.turn('next'),
      rollout.call('work3'),
      rollout.count(usage(200), usage(10))
    ],
    b,
    ['turn', 'cut', 'next']
  );
  assert.equal(
    later.unknown.some(g => g.startsWith('aggregate:')),
    true
  );
  // Nor is it among the records an interrupt left without their count: after a remote compaction before its turn (which an
  // interrupt ended), twelve such records (the most Hurry Up matches) still explain the next total.
  const started = t => ({ type: 'event_msg', payload: { type: 'task_started', turn_id: t } }),
    cut = t => ({ type: 'event_msg', payload: { type: 'turn_aborted', turn_id: t } });
  for (const version of ['0.157.0', '0.160.0']) {
    const capped = [
      rollout.meta('root', version),
      started('earlier'),
      rollout.turn('earlier'),
      rollout.record('root', 'earlier', 'r0', usage(50)),
      rollout.count(usage(50)),
      started('remote'),
      rollout.record('root', 'remote', 'c', usage(40)),
      { type: 'compacted', payload: { message: '', compaction_response_id: 'c' } },
      rollout.count(usage(50), usage(0)),
      rollout.turn('remote'),
      cut('remote'),
      ...Array.from({ length: 12 }, (_, i) => [
        started(`cut-${i}`),
        rollout.turn(`cut-${i}`),
        rollout.call(`work-${i}`),
        rollout.record('root', `cut-${i}`, `r-${i}`, usage(10)),
        cut(`cut-${i}`)
      ]).flat(),
      started('next'),
      rollout.turn('next'),
      rollout.record('root', 'next', 'r-next', usage(5)),
      rollout.count(usage(175), usage(5))
    ];
    const read = codexTranscript(capped, b, ['next']);
    assert.deepEqual([read.observations.map(o => o.tokens.input), read.unknown], [[5], []], version);
  }
});
test('a Codex response whose turn was interrupted before its count is counted once, whether a later total holds it or not', () => {
  // Codex 0.157.0 writes a response's record and adds it to the running total before its count, which an interrupt can cut off.
  const b = { root: { session: 'root' }, agent: 'root', parent: null };
  const read = (turns, ...rows) =>
    codexTranscript(
      [
        rollout.meta('root', '0.157.0'),
        rollout.turn('earlier'),
        rollout.record('root', 'earlier', 'r0', usage(50)),
        rollout.count(usage(50)),
        rollout.turn('cut'),
        rollout.call('old'),
        rollout.record('root', 'cut', 'r1', usage(100)),
        { type: 'event_msg', payload: { type: 'turn_aborted' } },
        rollout.turn('turn'),
        rollout.call('work'),
        ...rows
      ],
      b,
      turns
    );
  const seen = r => [r.observations.map(o => o.tokens.input), r.unknown.filter(g => g.startsWith('aggregate:')).length];
  const next = total => [rollout.record('root', 'turn', 'r2', usage(50)), rollout.count(usage(total), usage(50))];
  // The next count's total holds the cut response, or not (cut off before it was added); in another request or this one.
  for (const total of [200, 100]) {
    assert.deepEqual(seen(read(['turn'], ...next(total))), [[50], 0], String(total));
    assert.deepEqual(seen(read(['cut', 'turn'], ...next(total))), [[100, 50], 0], String(total));
  }
  // A count that repeats the cut response's usage (the rate-limit count of a usage-limit error or a local compaction) is
  // counted as another response: one too many, never one too few. A new response with the same usage is the same row.
  for (const turns of [['turn'], ['cut', 'turn']])
    assert.deepEqual(seen(read(turns, rollout.count(usage(150), usage(100)), ...next(200))), [
      turns.length > 1 ? [100, 100, 50] : [100, 50],
      0
    ]);
  // A remote compaction in the next turn: its record waits for no count, and the cut response shows first in the compaction's
  // count, which adds nothing of its own.
  const compaction = [
    rollout.record('root', 'turn', 'c', usage(40)),
    { type: 'compacted', payload: { message: '', compaction_response_id: 'c' } }
  ];
  assert.deepEqual(seen(read(['turn'], ...compaction, rollout.count(usage(150), usage(0)), ...next(200))), [[40, 50], 0]);
  // A total that grows by more than the response and the cut one is unknown, and so is a later one that grows by the cut one.
  assert.deepEqual(seen(read(['turn'], ...next(250))), [[50], 1]);
  assert.deepEqual(
    seen(read(['turn'], ...next(100), rollout.record('root', 'turn', 'r3', usage(50)), rollout.count(usage(250), usage(50)))),
    [[50, 50], 1]
  );
});
test('a Codex record no count added, of a turn no interrupt ended, explains no later growth', async t => {
  // Codex 0.157.0 and 0.160.0 write a remote compaction's record when its response completes, then refuse an output without
  // exactly one compaction: no compacted row, no count, and no persisted error. A later run that writes no records (resumed
  // by 0.147.0) loses a response's count to an interrupt; the next count's total holds it.
  const b = { root: { session: 'root' }, agent: 'root', parent: null };
  const rows = (version, own = []) => [
    rollout.meta('root', version),
    rollout.turn('earlier'),
    rollout.record('root', 'earlier', 'r0', usage(50)),
    rollout.count(usage(50)),
    rollout.record('root', 'earlier', 'failed', usage(1000000)),
    { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'earlier' } },
    rollout.turn('cut'),
    rollout.call('old'),
    { type: 'event_msg', payload: { type: 'turn_aborted' } },
    rollout.turn('current'),
    rollout.call('work'),
    ...own,
    rollout.count(usage(1000100), usage(50))
  ];
  for (const version of ['0.157.0', '0.160.0']) {
    const read = codexTranscript(rows(version), b, ['cut', 'current']);
    assert.deepEqual(
      [read.observations.map(o => o.tokens.input), read.unknown.filter(g => g.startsWith('aggregate:')).length],
      [[], 1],
      version
    );
    // Nor at a count of a turn with a record of its own: its rows do not tell such a record from one whose count a fatal error
    // cut off.
    const own = codexTranscript(rows(version, [rollout.record('root', 'current', 'r1', usage(50))]), b, ['cut', 'current']);
    assert.deepEqual(
      [own.observations.map(o => o.tokens.input), own.unknown.filter(g => g.startsWith('aggregate:')).length],
      [[50], 1],
      version
    );
  }
  // Under a stop-and-report cost limit that unknown refuses the next step.
  const { c, b: root, path } = setup(t, 'codex');
  await c.select(root, { provider: 'anthropic', model: 'one' });
  const limited = c.receive('root', 'cut', 'HURRY UP $0.50 stop');
  await c.select(limited, { provider: 'anthropic', model: 'one' });
  const next = c.continueRoot('root', 'current');
  write(path, rows('0.157.0'));
  await syncTranscript(c, next, { hook_event_name: 'PreToolUse', tool_use_id: 'work', transcript_path: path }, { env: {} });
  assert.deepEqual(
    [spent(c, limited).known, c.event(next, { id: 'after-failed-compaction', type: 'boundary', work: 'task' }).allow],
    [false, false]
  );
});
test('a Codex record an interrupt left without its count explains growth only at a count of a turn with a record of its own', async t => {
  // An earlier request's response is recorded and its count lost to an interrupt. Resumed by 0.147.0 (its total rebuilt from
  // the last count, without that response), a response of equal usage loses its count to another interrupt, unrecorded; the
  // next count's total holds the new response, not the old one.
  const b = { root: { session: 'root' }, agent: 'root', parent: null };
  const rows = (version, own = []) => [
    rollout.meta('root', version),
    rollout.turn('earlier'),
    rollout.record('root', 'earlier', 'r0', usage(50)),
    rollout.count(usage(50)),
    rollout.call('old'),
    rollout.record('root', 'earlier', 'old', usage(1000000)),
    { type: 'event_msg', payload: { type: 'turn_aborted', turn_id: 'earlier' } },
    rollout.turn('cut'),
    rollout.call('cut-work'),
    { type: 'event_msg', payload: { type: 'turn_aborted', turn_id: 'cut' } },
    rollout.turn('current'),
    rollout.call('work'),
    ...own,
    rollout.count(usage(1000100), usage(50))
  ];
  const read = rows => {
    const r = codexTranscript(rows, b, ['cut', 'current']);
    return [r.observations.map(o => o.tokens.input), r.unknown.filter(g => g.startsWith('aggregate:')).length];
  };
  for (const version of ['0.157.0', '0.160.0']) {
    assert.deepEqual(read(rows(version)), [[], 1], version);
    // A turn with a record of its own was written by a Codex that records each response it adds to the total: the
    // interrupted record explains the growth.
    assert.deepEqual(read(rows(version, [rollout.record('root', 'current', 'r1', usage(50))])), [[50], 0], version);
  }
  // Under a stop-and-report cost limit that unknown refuses the next step.
  const { c, b: root, path } = setup(t, 'codex');
  await c.select(root, { provider: 'anthropic', model: 'one' });
  const limited = c.receive('root', 'cut', 'HURRY UP $0.50 stop');
  await c.select(limited, { provider: 'anthropic', model: 'one' });
  const next = c.continueRoot('root', 'current');
  write(path, rows('0.157.0'));
  await syncTranscript(c, next, { hook_event_name: 'PreToolUse', tool_use_id: 'work', transcript_path: path }, { env: {} });
  assert.deepEqual(
    [spent(c, limited).known, c.event(next, { id: 'after-resumed-interrupt', type: 'boundary', work: 'task' }).allow],
    [false, false]
  );
});
test("a Codex 0.163.0 incomplete response is counted once, from its record, though its count names the previous response's usage as its last", async t => {
  // Tagged Codex 0.163.0: a response.incomplete ends the turn (protocol/src/error.rs, codex-api/src/sse/responses.rs). Its
  // token_usage_record is written and its usage added to the running total with last_token_usage left as it was (the previous
  // response's, zeros for none; session/mod.rs record_incomplete_response_usage), then a token_count (session/turn.rs) and the
  // turn's completion; no error row is persisted.
  const tokens = (input, output = 0) => ({ ...usage(input, output), total_tokens: input + output }),
    add = (a, b) => Object.fromEntries(Object.keys(a).map(k => [k, a[k] + b[k]]));
  // responses: [turn, response ID, usage, incomplete]; copied: a fork's history copied from its parent.
  const codex163 = (id, responses, copied = []) => {
    const rows = [rollout.meta(id, '0.163.0', copied.length > 0), ...copied],
      turns = new Map();
    let total = tokens(0),
      last = tokens(0),
      thread = tokens(0),
      at = null;
    for (const [turn, response, counts, incomplete] of responses) {
      if (turn !== at)
        rows.push(
          { type: 'event_msg', payload: { type: 'task_started', turn_id: turn } },
          rollout.turn(turn),
          rollout.call(`${turn}-work`)
        );
      at = turn;
      thread = add(thread, counts);
      turns.set(turn, add(turns.get(turn) ?? tokens(0), counts));
      total = add(total, counts);
      if (!incomplete) last = counts;
      rows.push(
        {
          type: 'token_usage_record',
          payload: {
            thread_id: id,
            turn_id: turn,
            session_id: 'root',
            root_turn_id: turn,
            response_id: response,
            usage: counts,
            turn_token_usage: turns.get(turn),
            thread_token_usage: thread
          }
        },
        {
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: { total_token_usage: total, last_token_usage: last, model_context_window: 272000 },
            rate_limits: null
          }
        }
      );
      if (incomplete) rows.push({ type: 'event_msg', payload: { type: 'task_complete', turn_id: turn, last_agent_message: null } });
    }
    return rows;
  };
  const root = { root: { session: 'root' }, agent: 'root', parent: null };
  const seen = (rows, turns, b = root) => {
    const r = codexTranscript(rows, b, turns);
    return [r.observations.map(o => o.tokens.input), r.unknown];
  };
  // Incomplete after a completed response of its turn; incomplete first; incomplete, then a completed response in the next turn.
  const second = codex163('root', [
    ['turn', 'r1', tokens(100, 10)],
    ['turn', 'r2', tokens(50, 5), true]
  ]);
  assert.deepEqual(seen(second, ['turn']), [[100, 50], []]);
  assert.deepEqual(seen(codex163('root', [['turn', 'r1', tokens(100, 10), true]]), ['turn']), [[100], []]);
  const then = codex163('root', [
    ['turn', 'r1', tokens(100, 10), true],
    ['next', 'r2', tokens(50, 5)]
  ]);
  assert.deepEqual(seen(then, ['turn', 'next']), [[100, 50], []]);
  assert.deepEqual(seen(then, ['next']), [[50], []]);
  // A helper whose first response is incomplete: its running total restarts with it, after its parent's copied count.
  const child = { ...root, agent: 'child', parent: 'root', turn: 'child-turn' };
  assert.deepEqual(
    seen(codex163('child', [['child-turn', 'c1', tokens(30, 5), true]], [rollout.turn('turn'), rollout.count(usage(999))]), [], child),
    [[30], []]
  );
  // A total that grows by more than the incomplete response's usage is still unknown.
  const grown = structuredClone(second);
  grown.at(-2).payload.info.total_token_usage.input_tokens += 7;
  assert.deepEqual(seen(grown, ['turn'])[1], [`aggregate:${grown.length - 2}`]);
  // Its cost is known: a cost limit allows the next step.
  const { c, b, path } = setup(t, 'codex');
  await c.select(b, { provider: 'anthropic', model: 'one' });
  write(path, second);
  await syncTranscript(c, b, { hook_event_name: 'PostToolUse', tool_use_id: 'turn-work', transcript_path: path }, { env: {} });
  assert.deepEqual(
    [spent(c, b).amount, spent(c, b).known, c.event(b, { id: 'after-incomplete', type: 'boundary', work: 'task' }).allow],
    ['180000', true, true]
  );
});
test('a forked Codex helper bound from its spawn result before it started is read from the turn it started in', async t => {
  const rows = [
    rollout.meta('child', '0.147.0', true),
    rollout.turn('turn'),
    rollout.count(usage(999)),
    rollout.turn('child-turn'),
    rollout.call('child-work'),
    rollout.count(usage(1029), usage(30))
  ];
  // Started (SubagentStart), or first seen in a hook of its own (Codex 0.147.0 sends no start hook for a fork).
  for (const started of [true, false]) {
    const { c, b, path } = setup(t, 'codex');
    await c.select(b, { provider: 'anthropic', model: 'one' });
    const child = c.attach(b, 'child');
    if (started) startCodexChild(c, { agent_id: 'child', turn_id: 'child-turn' });
    write(path, rows);
    // Started: its first turn's usage is read even when its first hook read is in a later turn.
    if (!started)
      await syncTranscript(
        c,
        child,
        { hook_event_name: 'PreToolUse', agent_id: 'child', turn_id: 'child-turn', tool_use_id: 'child-work', transcript_path: path },
        { env: {} }
      );
    // A later turn's hook does not move where its own history starts.
    write(path, [...rows, rollout.turn('child-turn-2'), rollout.call('child-work-2'), rollout.count(usage(1039), usage(10))]);
    await syncTranscript(
      c,
      child,
      { hook_event_name: 'PreToolUse', agent_id: 'child', turn_id: 'child-turn-2', tool_use_id: 'child-work-2', transcript_path: path },
      { env: {} }
    );
    assert.deepEqual([spent(c, b).amount, spent(c, b).known], ['40000', true], String(started));
  }
});
test('Claude transcript rows are read from tested and untested versions alike', () => {
  const b = { root: { session: 'root' }, agent: 'root', parent: null },
    versioned = v => [
      { ...user(), version: v },
      { ...assistant(), version: v }
    ];
  for (const version of ['2.1.222', '2.1.281', '2.1.282', '2.2.0', undefined]) {
    const parsed = claudeTranscript(versioned(version), b, ['turn'], 'anthropic');
    assert.equal(parsed.found, true);
    assert.equal(parsed.observations.length, 1, version);
    assert.deepEqual(parsed.unknown, []);
  }
  const mixed = claudeTranscript([...versioned('2.1.281'), { ...assistant('r9'), version: '9.9.9' }], b, ['turn'], 'anthropic');
  assert.equal(mixed.observations.length, 2);
  assert.deepEqual(mixed.unknown, []);
});
test("a Claude child transcript flushed after SubagentStop is read by the root's next hook, not left unknown", async t => {
  const { c, b, path } = setup(t);
  append(path, user(), assistant());
  await syncTranscript(c, b, { hook_event_name: 'PreToolUse', tool_use_id: 'control', transcript_path: path }, { env: {} });

  const child = c.attach(b, 'kid'),
    childFile = join(path.slice(0, -'.jsonl'.length), 'subagents', 'agent-kid.jsonl');
  await syncTranscript(c, child, { hook_event_name: 'SubagentStart', agent_id: 'kid', transcript_path: null }, { env: {} });
  await syncTranscript(
    c,
    child,
    { hook_event_name: 'SubagentStop', agent_id: 'kid', last_assistant_message: 'kid done', transcript_path: path },
    { env: {} }
  );
  c.finish(child, 'kid-stop');
  const known = () => total(c.runtime.read(b.root).ledger, c.runtime.read(b.root).expected).known;
  assert.equal(known(), false, 'the child transcript was not written yet');
  const reply = { ...assistant('kid-r1', 'none'), agentId: 'kid', uuid: 'kid-a' };
  reply.message.stop_reason = 'end_turn';
  reply.message.content = [{ type: 'text', text: 'kid done' }];
  execFileSync('mkdir', ['-p', join(path.slice(0, -'.jsonl'.length), 'subagents')]);
  append(childFile, reply);
  append(path, assistant('r2', 'work'));
  await syncTranscript(c, b, { hook_event_name: 'PreToolUse', tool_use_id: 'work', transcript_path: path }, { env: {} });
  assert.equal(known(), true);
});
// Claude Code 2.1.310 (fork subagents are on by default in claude -p and the Agent SDK since 2.1.302): a fork's file begins
// with what it was forked with, then its directive (a user row: the result of the Agent call that started it and a
// <fork-boilerplate> text). Forked from the main conversation: a fork-context-ref row, then a copy of the parent's response
// that called Agent. Forked from a helper: copies of that helper's rows (its prompt, and its response still streaming: no stop
// reason).
const v = row => ({ ...row, version: '2.1.310' }),
  FORK_TEXT = '<fork-boilerplate>\nYou are a worker fork.\n</fork-boilerplate>\n\nYour directive: fixture';
const directive = (agent, call, uuid) =>
  v({
    type: 'user',
    uuid,
    parentUuid: `${agent}-copy`,
    sessionId: 'root',
    agentId: agent,
    isSidechain: true,
    promptId: 'turn',
    message: {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: call, content: [{ type: 'text', text: 'Fork started — that fork is you.' }] },
        { type: 'text', text: FORK_TEXT }
      ]
    }
  });
const reply = (agent, request, parent) => {
  const r = v({ ...assistant(request, 'none'), agentId: agent, isSidechain: true, uuid: `${agent}-reply`, parentUuid: parent });
  r.message.stop_reason = 'end_turn';
  r.message.content = [{ type: 'text', text: `${agent} done` }];
  return r;
};
// An assistant row of `agent` (null: the root's) whose response calls Agent.
const agentCall = (agent, request, call, parent) => {
  const r = v({
    ...assistant(request, call),
    ...(agent ? { agentId: agent, isSidechain: true } : {}),
    uuid: `${request}-call`,
    parentUuid: parent
  });
  r.message.content = [{ type: 'tool_use', id: call, name: 'Agent', input: { subagent_type: 'fork' } }];
  return r;
};
test("a Claude fork's own transcript starts at its directive: the parent's rows copied before it are not counted again", async t => {
  const { c, b, path } = setup(t),
    dir = join(path.slice(0, -'.jsonl'.length), 'subagents'),
    file = agent => join(dir, `agent-${agent}.jsonl`);
  const call = v(assistant('r1', 'fork-call'));
  call.message.content = [{ type: 'tool_use', id: 'fork-call', name: 'Agent' }];
  append(path, user(), call);
  await syncTranscript(c, b, { hook_event_name: 'PreToolUse', tool_use_id: 'fork-call', transcript_path: path }, { env: {} });
  const kid = c.attach(b, 'kid');
  execFileSync('mkdir', ['-p', dir]);
  await syncTranscript(c, kid, { hook_event_name: 'SubagentStart', agent_id: 'kid', transcript_path: null }, { env: {} });
  append(
    file('kid'),
    { type: 'fork-context-ref', agentId: 'kid', parentSessionId: 'root', parentLastUuid: 'u', contextLength: 1 },
    { ...call, agentId: 'kid', isSidechain: true, uuid: 'kid-copy', parentUuid: null },
    directive('kid', 'fork-call', 'kid-directive'),
    reply('kid', 'kid-r2', 'kid-directive')
  );
  await syncTranscript(
    c,
    kid,
    {
      hook_event_name: 'SubagentStop',
      agent_id: 'kid',
      last_assistant_message: 'kid done',
      transcript_path: path,
      agent_transcript_path: file('kid')
    },
    { env: {} }
  );
  c.finish(kid, 'kid-stop');
  assert.deepEqual(
    [spent(c, b).amount, spent(c, b).known, spent(c, b).approximate],
    ['280000', true, false],
    "r1 and the fork's own kid-r2, each once"
  );
  // A helper that forks: the fork (attached to the root, as SubagentStart names no parent) holds copies of the helper's rows.
  const helper = c.attach(b, 'sub'),
    prompt = v({
      type: 'user',
      uuid: 'sub-prompt',
      parentUuid: null,
      sessionId: 'root',
      agentId: 'sub',
      isSidechain: true,
      promptId: 'turn',
      message: { role: 'user', content: 'fixture-only helper prompt' }
    });
  const subCall = v({
    ...assistant('sub-r1', 'sub-fork-call'),
    agentId: 'sub',
    isSidechain: true,
    uuid: 'sub-call',
    parentUuid: 'sub-prompt'
  });
  subCall.message.content = [{ type: 'tool_use', id: 'sub-fork-call', name: 'Agent' }];
  append(file('sub'), prompt, subCall);
  await syncTranscript(
    c,
    helper,
    { hook_event_name: 'PreToolUse', agent_id: 'sub', tool_use_id: 'sub-fork-call', transcript_path: path },
    { env: {} }
  );
  const streaming = structuredClone(subCall);
  streaming.message.stop_reason = null;
  streaming.message.usage.output_tokens = 1;
  const nested = c.attach(b, 'nested');
  await syncTranscript(c, nested, { hook_event_name: 'SubagentStart', agent_id: 'nested', transcript_path: null }, { env: {} });
  append(
    file('nested'),
    { ...prompt, agentId: 'nested' },
    { ...streaming, agentId: 'nested', uuid: 'nested-copy' },
    directive('nested', 'sub-fork-call', 'nested-directive'),
    reply('nested', 'nested-r2', 'nested-directive')
  );
  await syncTranscript(
    c,
    nested,
    {
      hook_event_name: 'SubagentStop',
      agent_id: 'nested',
      last_assistant_message: 'nested done',
      transcript_path: path,
      agent_transcript_path: file('nested')
    },
    { env: {} }
  );
  assert.deepEqual(
    [spent(c, b).amount, spent(c, b).known, spent(c, b).approximate],
    ['560000', true, false],
    'and sub-r1 and nested-r2, each once'
  );
});
test("a Claude fork started by a fork starts at its own directive, not at the copy of its parent's", async t => {
  // Forked from a fork, a fork's file also holds a copy of that fork's directive and of its responses (the one that called Agent
  // still streaming). The fork's own directive answers the Agent call in that last copied response.
  const { c, b, path } = setup(t),
    dir = join(path.slice(0, -'.jsonl'.length), 'subagents'),
    file = agent => join(dir, `agent-${agent}.jsonl`);
  const call = agentCall(null, 'r1', 'fork-call', 'u');
  append(path, user(), call);
  await syncTranscript(c, b, { hook_event_name: 'PreToolUse', tool_use_id: 'fork-call', transcript_path: path }, { env: {} });
  const kid = c.attach(b, 'kid');
  execFileSync('mkdir', ['-p', dir]);
  await syncTranscript(c, kid, { hook_event_name: 'SubagentStart', agent_id: 'kid', transcript_path: null }, { env: {} });
  const kidCall = agentCall('kid', 'kid-r2', 'kid-fork-call', 'kid-directive');
  append(
    file('kid'),
    { type: 'fork-context-ref', agentId: 'kid', parentSessionId: 'root', parentLastUuid: 'u', contextLength: 1 },
    { ...call, agentId: 'kid', isSidechain: true, uuid: 'kid-copy', parentUuid: null },
    directive('kid', 'fork-call', 'kid-directive'),
    kidCall
  );
  await syncTranscript(
    c,
    kid,
    { hook_event_name: 'PreToolUse', agent_id: 'kid', tool_use_id: 'kid-fork-call', transcript_path: path },
    { env: {} }
  );
  const grand = c.attach(b, 'grand'),
    copy = row => ({ ...structuredClone(row), agentId: 'grand' }),
    streaming = copy(kidCall);
  streaming.message.stop_reason = null;
  streaming.message.usage.output_tokens = 1;
  await syncTranscript(c, grand, { hook_event_name: 'SubagentStart', agent_id: 'grand', transcript_path: null }, { env: {} });
  append(
    file('grand'),
    copy({ ...call, uuid: 'kid-copy', parentUuid: null }),
    copy(directive('kid', 'fork-call', 'kid-directive')),
    streaming,
    { ...directive('grand', 'kid-fork-call', 'grand-directive'), parentUuid: 'kid-r2-call' },
    reply('grand', 'grand-r3', 'grand-directive')
  );
  await syncTranscript(
    c,
    grand,
    {
      hook_event_name: 'SubagentStop',
      agent_id: 'grand',
      last_assistant_message: 'grand done',
      transcript_path: path,
      agent_transcript_path: file('grand')
    },
    { env: {} }
  );
  const cost = spent(c, b);
  assert.deepEqual(
    [cost.amount, cost.known, cost.approximate, Boolean(cost.provisional)],
    ['420000', true, false, false],
    'r1, kid-r2 and grand-r3, each once'
  );
});
test('a Claude fork Claude Code starts itself from the main conversation has a directive with no Agent call', async t => {
  // Claude Code 2.1.301 and 2.1.310 /subtask (spawnForkFromDirective, also /btw promotion): the fork's file begins with a
  // fork-context-ref row, then any messages it was given, then its directive as text alone, then its own rows.
  const { c, b, path } = setup(t),
    dir = join(path.slice(0, -'.jsonl'.length), 'subagents'),
    file = join(dir, 'agent-kid.jsonl');
  const done = v(assistant('r1', 'work'));
  append(path, user(), done);
  await syncTranscript(c, b, { hook_event_name: 'PreToolUse', tool_use_id: 'work', transcript_path: path }, { env: {} });
  const kid = c.attach(b, 'kid');
  execFileSync('mkdir', ['-p', dir]);
  await syncTranscript(c, kid, { hook_event_name: 'SubagentStart', agent_id: 'kid', transcript_path: null }, { env: {} });
  const text = (uuid, parentUuid, body) =>
    v({
      type: 'user',
      uuid,
      parentUuid,
      sessionId: 'root',
      agentId: 'kid',
      isSidechain: true,
      promptId: 'turn',
      message: { role: 'user', content: [{ type: 'text', text: body }] }
    });
  append(
    file,
    { type: 'fork-context-ref', agentId: 'kid', parentSessionId: 'root', parentLastUuid: 'a-r1-work', contextLength: 2 },
    { ...done, agentId: 'kid', isSidechain: true, uuid: 'kid-copy', parentUuid: null },
    text('kid-directive', 'kid-copy', FORK_TEXT),
    reply('kid', 'kid-r2', 'kid-directive')
  );
  await syncTranscript(
    c,
    kid,
    {
      hook_event_name: 'SubagentStop',
      agent_id: 'kid',
      last_assistant_message: 'kid done',
      transcript_path: path,
      agent_transcript_path: file
    },
    { env: {} }
  );
  c.finish(kid, 'kid-stop');
  const cost = spent(c, b);
  assert.deepEqual(
    [cost.amount, cost.known, cost.approximate, Boolean(cost.provisional)],
    ['280000', true, false, false],
    "r1 and the fork's own kid-r2, each once"
  );
  // Only the first such text after the fork-context-ref is a directive: a later message that starts like one is the fork's own
  // input, as is one in a fork the Agent tool started.
  const later = [
    reply('kid', 'kid-r2', 'kid-directive'),
    text('later', 'kid-reply', FORK_TEXT),
    v({ ...reply('kid', 'kid-r3', 'later'), uuid: 'kid-r3' })
  ];
  const kidBinding = { ...b, agent: 'kid', parent: 'root' },
    ref = { type: 'fork-context-ref', agentId: 'kid', parentSessionId: 'root', parentLastUuid: 'u', contextLength: 1 };
  assert.equal(
    claudeTranscript([ref, text('kid-directive', null, FORK_TEXT), ...later], kidBinding, [], 'anthropic').observations.length,
    2
  );
  const call = v({ ...assistant('r1', 'fork-call'), agentId: 'kid', isSidechain: true, uuid: 'kid-copy', parentUuid: null });
  call.message.content = [{ type: 'tool_use', id: 'fork-call', name: 'Agent' }];
  assert.equal(
    claudeTranscript([ref, call, directive('kid', 'fork-call', 'kid-directive'), ...later], kidBinding, [], 'anthropic').observations
      .length,
    2
  );
});
test("a Claude helper's text that starts like a fork directive, without the result of an Agent call it made, is not one", t => {
  const { b } = setup(t),
    kid = { ...b, agent: 'kid', parent: 'root' };
  const prompt = v({
    type: 'user',
    uuid: 'p',
    parentUuid: null,
    sessionId: 'root',
    agentId: 'kid',
    isSidechain: true,
    promptId: 'turn',
    message: { role: 'user', content: 'fixture-only helper prompt' }
  });
  const first = v({ ...assistant('kid-r1', 'work'), agentId: 'kid', uuid: 'a1', parentUuid: 'p' }),
    second = v({ ...assistant('kid-r2', 'more'), agentId: 'kid', uuid: 'a2', parentUuid: 'm' });
  const message = content =>
    v({
      type: 'user',
      uuid: 'm',
      parentUuid: 'a1',
      sessionId: 'root',
      agentId: 'kid',
      isSidechain: true,
      promptId: 'turn',
      message: { role: 'user', content }
    });
  for (const [what, content] of [
    ['a message', [{ type: 'text', text: FORK_TEXT }]],
    [
      "another tool's result",
      [
        { type: 'tool_result', tool_use_id: 'work', content: 'ok' },
        { type: 'text', text: FORK_TEXT }
      ]
    ],
    ['the marker inside a tool result', [{ type: 'tool_result', tool_use_id: 'work', content: [{ type: 'text', text: FORK_TEXT }] }]]
  ]) {
    const parsed = claudeTranscript([prompt, first, message(content), second], kid, [], 'anthropic');
    assert.deepEqual(
      parsed.observations.map(o => o.tokens.input),
      [100, 100],
      what
    );
  }
  // The root's own text is never read for a fork's directive.
  const root = claudeTranscript(
    [
      user(),
      assistant('r1', 'work'),
      { ...user(), uuid: 'm', message: { role: 'user', content: [{ type: 'text', text: FORK_TEXT }] } },
      assistant('r2', 'more')
    ],
    b,
    ['turn'],
    'anthropic'
  );
  assert.equal(root.observations.length, 2);
});
test("a Claude child's streaming snapshot without cache counts does not leave cost unknown or its first request in flight", async t => {
  // Live Claude 2.1.281 orchestrator: the child's first response (two Bash calls) was only ever written as the streaming
  // snapshot (no stop_reason, usage {input, output:0} without cache fields). Recorded as an unpriced non-final entry it made
  // covered cost unknown forever, denied the child's and the parent's work ('constraints-unresolved') and kept the child's
  // first request in flight, so uninstall then refused with 'active'.
  const { c, b, path } = setup(t);
  append(path, user(), assistant());
  await syncTranscript(c, b, { hook_event_name: 'PreToolUse', tool_use_id: 'control', transcript_path: path }, { env: {} });
  const child = c.attach(b, 'kid'),
    dir = join(path.slice(0, -'.jsonl'.length), 'subagents'),
    childFile = join(dir, 'agent-kid.jsonl');
  c.rememberModel(child, { provider: 'anthropic', model: 'one' }); // each hook selects the configured model (ANTHROPIC_MODEL on the live route)
  await syncTranscript(c, child, { hook_event_name: 'SubagentStart', agent_id: 'kid', transcript_path: null }, { env: {} });
  assert.equal(Object.keys(c.runtime.read(b.root).inflight).length, 1, "the child's first request is upcoming");
  const snapshotRow = (call, uuid) => ({
    type: 'assistant',
    uuid,
    parentUuid: 'u',
    sessionId: 'root',
    agentId: 'kid',
    version: '2.1.222',
    message: {
      id: 'kid-r1',
      model: 'one',
      stop_reason: null,
      content: [{ type: 'tool_use', id: call }],
      usage: { input_tokens: 7187, output_tokens: 0 }
    }
  });
  execFileSync('mkdir', ['-p', dir]);
  append(childFile, snapshotRow('bash-1', 'k1'), snapshotRow('bash-2', 'k2'));
  const out = await hook(c, {
    hook_event_name: 'PreToolUse',
    session_id: 'root',
    agent_id: 'kid',
    prompt_id: 'turn',
    tool_use_id: 'bash-1',
    tool_name: 'Bash',
    tool_input: { command: 'true' },
    transcript_path: path
  });
  assert.notEqual(out?.hookSpecificOutput?.permissionDecision, 'deny', JSON.stringify(out));
  let state = c.runtime.read(b.root),
    cost = total(state.ledger, state.expected);
  assert.deepEqual(cost.unknown, Object.keys(state.inflight), 'only the still-settling first request is open');
  const settled = total(
    state.ledger,
    state.expected.filter(a => !Object.hasOwn(state.inflight, a))
  );
  assert.equal(settled.known, true, 'the tool expectation is estimated, not unknown');
  assert.equal(settled.approximate, true);
  // The child's final answer is its first complete row: it settles the upcoming request.
  const reply = {
    type: 'assistant',
    uuid: 'k3',
    parentUuid: 'k2',
    sessionId: 'root',
    agentId: 'kid',
    version: '2.1.222',
    message: {
      id: 'kid-r2',
      model: 'one',
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'kid done' }],
      usage: { input_tokens: 7300, output_tokens: 40, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
    }
  };
  append(childFile, reply);
  await syncTranscript(
    c,
    child,
    {
      hook_event_name: 'SubagentStop',
      agent_id: 'kid',
      last_assistant_message: 'kid done',
      transcript_path: path,
      agent_transcript_path: childFile
    },
    { env: {} }
  );
  state = c.runtime.read(b.root);
  assert.deepEqual(Object.keys(state.inflight), [], 'nothing is left in flight');
  assert.equal(total(state.ledger, state.expected).known, true);
});
test("a hook's own new expectation is settling, not unknown, to concurrent hooks until that hook estimates it", async t => {
  // Live Claude orchestrator: parallel hook processes each recorded their tool expectation before estimating it. Another
  // participant's hook evaluating in that window saw covered cost 'unknown' and denied work (constraints-unresolved).
  const { c, b, path } = setup(t);
  append(path, user(), assistant());
  await syncTranscript(c, b, { hook_event_name: 'PreToolUse', tool_use_id: 'control', transcript_path: path }, { env: {} });
  c.rememberModel(b, { provider: 'anthropic', model: 'one' });
  const child = c.attach(b, 'kid');
  c.rememberModel(child, { provider: 'anthropic', model: 'one' });
  const original = c.approximate.bind(c);
  let seen = null;
  c.approximate = async (binding, args) => {
    const s = c.runtime.read(b.root);
    seen ??= {
      settled: total(
        s.ledger,
        s.expected.filter(a => !Object.hasOwn(s.inflight, a))
      ).known,
      inflight: Object.keys(s.inflight).length
    };
    return original(binding, args);
  };
  await syncTranscript(
    c,
    child,
    {
      hook_event_name: 'PreToolUse',
      tool_use_id: 'kid-tool',
      tool_input: { command: 'ls' },
      transcript_path: join(path, '..', 'missing.jsonl')
    },
    { env: {} }
  );
  assert.deepEqual(seen, { settled: true, inflight: 1 }, 'other participants may proceed while this hook settles its expectation');
  const s = c.runtime.read(b.root),
    cost = total(s.ledger, s.expected);
  assert.deepEqual(s.inflight, {});
  assert.equal(cost.known, true);
  assert.equal(cost.approximate, true);
  // With nothing to estimate from, the expectation stops settling when the hook ends and stays unknown.
  const bare = c.attach(b, 'bare');
  await syncTranscript(
    c,
    bare,
    { hook_event_name: 'PreToolUse', tool_use_id: 'bare-tool', transcript_path: join(path, '..', 'missing.jsonl') },
    { env: {} }
  );
  const after = c.runtime.read(b.root);
  assert.deepEqual(after.inflight, {});
  assert.equal(total(after.ledger, after.expected).known, false);
});
test("a Codex helper's first request is upcoming at SubagentStart and is estimated if its session ends before usage", async t => {
  // Live Codex orchestrator: the helper's origin expectation had no model and no text to estimate from, so it was recorded
  // unknown at SubagentStart and every later task tool of both participants was denied (constraints-unresolved).
  const { c, b, path } = setup(t, 'codex');
  const tokens = n => ({
    input_tokens: n,
    cached_input_tokens: 0,
    cache_write_input_tokens: 0,
    output_tokens: 2,
    reasoning_output_tokens: 0
  });
  writeFileSync(
    path,
    [
      { type: 'session_meta', payload: { id: 'root', cli_version: '0.147.0', model_provider: 'anthropic' } },
      { type: 'turn_context', payload: { turn_id: 'turn', model: 'one' } },
      { type: 'response_item', payload: { type: 'function_call', call_id: 'spawn' } },
      { type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: tokens(900), last_token_usage: tokens(900) } } }
    ]
      .map(r => JSON.stringify(r) + '\n')
      .join('')
  );
  await syncTranscript(c, b, { hook_event_name: 'PreToolUse', turn_id: 'turn', tool_use_id: 'spawn', transcript_path: path }, { env: {} });
  const child = c.attach(b, 'kid'),
    rollout = join(path, '..', 'kid.jsonl');
  writeFileSync(
    rollout,
    JSON.stringify({
      type: 'session_meta',
      payload: { id: 'kid', cli_version: '0.147.0', model_provider: 'anthropic', parent_thread_id: 'root' }
    }) + '\n'
  );
  await syncTranscript(c, child, { hook_event_name: 'SubagentStart', agent_id: 'kid', transcript_path: rollout }, { env: {} });
  let s = c.runtime.read(b.root);
  assert.equal(Object.values(s.inflight).filter(a => a === 'kid').length, 1, "the helper's first request is upcoming");
  assert.equal(
    total(
      s.ledger,
      s.expected.filter(a => !Object.hasOwn(s.inflight, a))
    ).known,
    true,
    'nothing else is blocked'
  );
  await c.settleInflight(child, 'session-end');
  s = c.runtime.read(b.root);
  assert.deepEqual(s.inflight, {});
  const cost = total(s.ledger, s.expected);
  assert.equal(cost.known, true);
  assert.equal(cost.approximate, true, "estimated from the parent's host-counted context with the parent's model");
});
