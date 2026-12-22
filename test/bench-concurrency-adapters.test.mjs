import test from 'node:test';
import assert from 'node:assert/strict';
import { Controller, emptyTokens, exclusiveTokens } from '../integrations/common.mjs';
import { contract, HOSTS } from '../integrations/registry.mjs';
import { DRIVERS } from './bench-adapter-drivers.mjs';
import { deterministicFixture } from './product-harness.mjs';
import { temp, t3, controller, prompt, turn, tool, SCHEMA, CURRENT_SCHEMA } from './t3-test-helpers.mjs';

// Tier 2. Capture a native request and exercise its binding through a fresh
// controller, as an independent hook process would. Use native tool names.
const tasks = {
  codex: 'exec_command',
  claude: 'Read',
  pi: 'read',
  opencode: 'read',
  grok: 'read_file',
  antigravity: 'view_file',
  copilot: 'view',
  cursor: 'Read'
};
for (const adapter of [...HOSTS, 'opencode2']) {
  test('Tier 2 · ' + adapter + ' adapter contract', async t => {
    const host = adapter === 'opencode2' ? 'opencode' : adapter;
    const versions = contract(host).versions;
    const hostVersion = adapter === 'opencode' ? versions.findLast(v => v.startsWith('1.')) : versions.at(-1);
    const f = deterministicFixture(t, host, 'contract', { home: true, mode: 'stop-now', hostVersion });
    f.options.hostVersion = hostVersion;
    const native = await DRIVERS[adapter](t, f);
    const c = new Controller(f.config, f.options);
    c.t3Found = null;
    const b = c.require('root'),
      state = () => c.runtime.read(b.root);
    await t.test('identity and live task admission', async () => {
      assert.equal(b.runId, c.runtime.receipt(b.root).runId);
      assert.equal(state().intent.limits.timeMs, 60000);
      assert.equal(await native('first', tasks[host]), true);
    });
    await t.test('helper capability and parentage', () => {
      if (!f.config.capabilities.children) assert.throws(() => c.attach(b, 'child'), { code: 'parentage' });
      else {
        const child = c.attach(b, 'child');
        assert.equal(child.runId, b.runId);
        assert.equal(state().people[child.agent].parent, b.agent);
      }
    });
    await t.test('accounting stays on the captured receipt', async () => {
      if (f.config.capabilities.usage) {
        const result = await c.usage(b, {
          activity: 'own',
          provider: 'fixture',
          model: 'model',
          tokens: { ...emptyTokens(), input: 7 },
          semantics: exclusiveTokens
        });
        assert.equal(result.error, undefined);
        assert.equal(state().ledger.own.observation.participant, b.agent);
      } else {
        assert.equal(state().capabilities.usage, false);
        assert.deepEqual(state().ledger, {});
      }
    });
    await t.test('native tool refusal on expiry', async () => {
      f.advance(61000);
      assert.equal(await native('late', tasks[host]), false);
      assert.equal(state().triggered, true);
    });
    const end = c.require('root');
    await t.test('only the current execution may close', () => {
      assert.equal(c.finish(b, 'stale').stale, true);
      assert.equal(c.active(end), true);
      c.finish(end, 'end');
      assert.equal(c.active(end), false);
    });
    await t.test('resumption preserves expiry and rejects late cancellation', () => {
      const next = c.continueRoot('root', 'resumed');
      assert.equal(next.runId, b.runId);
      assert.equal(next.epoch, end.epoch + 1);
      assert.equal(c.event(end, { id: 'cancel', type: 'stop-result', confirmed: true }).stale, true);
      assert.equal(state().triggered, true);
      assert.equal(c.active(next), true);
    });
  });
}

for (const schema of [SCHEMA, CURRENT_SCHEMA])
  test('Tier 2 · ' + schema.app + ' projects independent parents and delegated work', async t => {
    const dir = temp(t),
      db = t3(dir, { schema }),
      c = controller(dir, db);
    const text = 'HURRY UP 1m';
    turn(db, { text });
    await prompt(c, 'session-a', 'start', text);
    const b = c.require('session-a');
    assert.equal(c.t3Run('thread-a', 'run-1').runId, b.runId);
    db.subagent({ id: 'owned', parent: 'thread-a', run: 'run-1', child: 'child' });
    turn(db, {
      thread: 'child',
      run: 'child-run',
      native: 'kid',
      text: 'inspect',
      createdBy: 'agent',
      creationSource: 'mcp',
      senderThreadId: 'thread-a'
    });
    await prompt(c, 'kid', 'start', 'inspect');
    assert.equal(c.require('kid').runId, b.runId);
    assert.equal(c.runtime.read(b.root).people.kid.parent, b.agent);
    turn(db, { thread: 'peer', run: 'other', native: 'peer-session', text });
    await prompt(c, 'peer-session', 'start', text);
    const other = c.require('peer-session');
    const before = c.runtime.receipt(b.root);
    const result = await tool(c, other.session, other.turn, 'mcp__t3_code__task_cancel', { taskId: 'owned' });
    assert.equal(result.hookSpecificOutput.permissionDecision, 'deny');
    assert.deepEqual(c.runtime.receipt(b.root), before);
    db.finish('run-1');
    turn(db, { run: 'next', ordinal: 2, text: 'done', createdBy: 'agent', creationSource: 'server', notification: {} });
    await prompt(c, b.session, 'next', 'done');
    assert.equal(c.t3Run('thread-a', 'next').runId, b.runId);
  });
