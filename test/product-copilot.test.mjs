import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { uninstall, status } from '../installer/lifecycle.mjs';
import { handle as handleCopilot, hookFailure } from '../integrations/copilot.mjs';
import { formatClock } from '../src/core.mjs';
import { eventController, eventHome, eventHook } from './product-install.mjs';

const envFixture = t => eventHome(t, 'copilot');
const controllerFixture = (t, options) => eventController(t, 'copilot', '1.0.125', 'root', options);
function installCopilot(f, { version = '1.0.125', ...options } = {}) {
  const g = eventHook(f, 'copilot', { version, ...options });
  return { ...g, send: (event, payload) => g.send(payload, event) };
}

test('Copilot CLI: global and project install/status/uninstall round-trip writes version 1 hooks, MCP config and skill', t => {
  for (const scope of ['global', 'project']) {
    const f = envFixture(t);
    const g = installCopilot(f, { scope });
    assert.equal(g.installed.registered, true, scope);
    const hookFile =
      scope === 'global' ? join(f.env.COPILOT_HOME, 'hooks', 'hurry-up.json') : join(f.work, '.github', 'hooks', 'hurry-up.json');
    const mcpFile = scope === 'global' ? join(f.env.COPILOT_HOME, 'mcp-config.json') : join(f.work, '.github', 'mcp.json');
    const skillFile =
      scope === 'global'
        ? join(f.env.COPILOT_HOME, 'skills', 'hurry-up', 'SKILL.md')
        : join(f.work, '.github', 'skills', 'hurry-up', 'SKILL.md');
    assert.ok(existsSync(hookFile), hookFile);
    assert.ok(existsSync(mcpFile), mcpFile);
    assert.ok(existsSync(skillFile), skillFile);
    const hooksJson = JSON.parse(readFileSync(hookFile, 'utf8'));
    assert.equal(hooksJson.version, 1);
    for (const event of [
      'userPromptSubmitted',
      'preToolUse',
      'postToolUse',
      'postToolUseFailure',
      'subagentStart',
      'subagentStop',
      'agentStop',
      'sessionEnd'
    ]) {
      assert.equal(hooksJson.hooks[event]?.length, 1, event);
      const entry = hooksJson.hooks[event][0];
      assert.equal(entry.type, 'command');
      assert.equal(entry.timeoutSec, 10);
      assert.match(entry.bash, new RegExp(`entry\\.mjs.*${event}$`));
      assert.match(entry.powershell, new RegExp(`entry\\.mjs.*${event}$`));
    }
    const mcpJson = JSON.parse(readFileSync(mcpFile, 'utf8'));
    assert.equal(mcpJson.mcpServers['hurryup-copilot'].type, 'local');
    assert.deepEqual(mcpJson.mcpServers['hurryup-copilot'].tools, ['*']);
    assert.equal(status(g.options, g.deps).registered, true);
    assert.equal(uninstall(g.options, g.deps).registered, false);
    for (const path of [hookFile, mcpFile, skillFile]) assert.equal(existsSync(path), false, path);
  }
});

test('Copilot CLI: installed entry handles camelCase events via argv[3], defaultCap, local clock/status and sessionEnd', t => {
  const f = envFixture(t);
  mkdirSync(f.env.HURRY_UP_CONFIG_HOME, { recursive: true });
  writeFileSync(join(f.env.HURRY_UP_CONFIG_HOME, 'config.json'), JSON.stringify({ defaultCap: { timeMs: 300000 } }));
  const g = installCopilot(f, { scope: 'project' });

  // CamelCase stdin omits hookEventName; argv[3] supplies it.
  assert.deepEqual(
    g.send('userPromptSubmitted', { sessionId: 's1', timestamp: 1704614400000, cwd: f.work, prompt: 'HURRY UP\nFix tests' }),
    {}
  );
  assert.deepEqual(
    g.send('preToolUse', { sessionId: 's1', timestamp: 1704614401000, cwd: f.work, toolName: 'bash', toolArgs: '{"command":"ls"}' }),
    {}
  );
  const post1 = g.send('postToolUse', {
    sessionId: 's1',
    timestamp: 1704614402000,
    cwd: f.work,
    toolName: 'bash',
    toolArgs: '{"command":"ls"}',
    toolResult: { resultType: 'success', textResultForLlm: 'README.md' }
  });
  assert.match(post1.additionalContext, /^HURRYUP: Active limit: 5m/);

  // Second postToolUse does not repeat announcement.
  assert.deepEqual(
    g.send('postToolUse', {
      sessionId: 's1',
      timestamp: 1704614403000,
      cwd: f.work,
      toolName: 'view',
      toolArgs: { path: 'README.md' },
      toolResult: { resultType: 'success', textResultForLlm: 'ok' }
    }),
    {}
  );

  // Local hurryup_clock and hurryup_status answered directly on preToolUse via denial reason.
  const clk = g.send('preToolUse', {
    sessionId: 's1',
    timestamp: 1704614404000,
    cwd: f.work,
    toolName: 'hurryup-copilot-hurryup_clock',
    toolArgs: {}
  });
  assert.equal(clk.permissionDecision, 'deny');
  assert.match(clk.permissionDecisionReason, /^HURRYUP: active[\s\S]*left[\s\S]*reserve/);

  const st = g.send('preToolUse', {
    sessionId: 's1',
    timestamp: 1704614405000,
    cwd: f.work,
    toolName: 'hurryup_status',
    toolArgs: {}
  });
  assert.equal(st.permissionDecision, 'deny');
  assert.match(st.permissionDecisionReason, /Elapsed/i);

  const ctrl = g.send('preToolUse', {
    sessionId: 's1',
    timestamp: 1704614405500,
    cwd: f.work,
    toolName: 'hurryup-copilot__hurryup_control',
    toolArgs: {}
  });
  assert.equal(ctrl.permissionDecision, 'deny');
  assert.match(ctrl.permissionDecisionReason, /no longer used|reads limits itself/i);

  assert.deepEqual(g.send('sessionEnd', { sessionId: 's1', timestamp: 1704614406000, cwd: f.work, reason: 'complete' }), {});
  assert.equal(status(g.options, g.deps).active, false);
  assert.equal(uninstall(g.options, g.deps).registered, false);
});

test('Copilot CLI: preToolUse enforces stop-and-report, refuses cost limits honestly and blocks delegation after limit', async t => {
  const f = controllerFixture(t, { mode: 'stop-now' });
  await handleCopilot(f.c, {
    hookEventName: 'userPromptSubmitted',
    sessionId: 'root',
    timestamp: 1000,
    prompt: 'HURRY UP 1m'
  });
  assert.deepEqual(
    await handleCopilot(f.c, {
      hookEventName: 'preToolUse',
      sessionId: 'root',
      timestamp: 1001,
      toolName: 'bash',
      toolArgs: { command: 'ls' }
    }),
    {}
  );
  f.advance(60001);
  const denied = await handleCopilot(f.c, {
    hookEventName: 'preToolUse',
    sessionId: 'root',
    timestamp: 62000,
    toolName: 'bash',
    toolArgs: { command: 'ls' }
  });
  assert.equal(denied.permissionDecision, 'deny');
  assert.match(denied.permissionDecisionReason, /^HURRYUP: /);

  const delDenied = await handleCopilot(f.c, {
    hookEventName: 'preToolUse',
    sessionId: 'root',
    timestamp: 62001,
    toolName: 'task',
    toolArgs: { prompt: 'do more' }
  });
  assert.equal(delDenied.permissionDecision, 'deny');
  assert.match(delDenied.permissionDecisionReason, /Delegation is refused/);

  // Cost limits are honestly refused because Copilot CLI exposes no per-request token usage.
  await handleCopilot(f.c, {
    hookEventName: 'userPromptSubmitted',
    sessionId: 'cost-s',
    timestamp: 2000,
    prompt: 'HURRY UP $1\nFix it.'
  });
  const costDenied = await handleCopilot(f.c, {
    hookEventName: 'preToolUse',
    sessionId: 'cost-s',
    timestamp: 2001,
    toolName: 'bash',
    toolArgs: { command: 'ls' }
  });
  assert.equal(costDenied.permissionDecision, 'deny');
  assert.match(costDenied.permissionDecisionReason, /no per-request usage|cannot be enforced/i);
});

test('Copilot CLI: postToolUse and postToolUseFailure loop guard catches identical failures, distinguishes commands and resets on edit', async t => {
  const f = controllerFixture(t, { mode: 'stop-now' });
  await handleCopilot(f.c, {
    hookEventName: 'userPromptSubmitted',
    sessionId: 'root',
    timestamp: 1000,
    prompt: 'HURRY UP 10m'
  });
  // First tool succeeds and carries announcement.
  const first = await handleCopilot(f.c, {
    hookEventName: 'postToolUse',
    sessionId: 'root',
    toolName: 'view',
    toolArgs: { path: 'a.js' },
    toolResult: { resultType: 'success', textResultForLlm: 'ok' }
  });
  f.c.handoff();
  assert.match(first.additionalContext, /^HURRYUP: Active limit: 10m/);

  // Four distinct failing commands must NOT false-trigger loop guard.
  for (let i = 1; i <= 4; i++) {
    await handleCopilot(f.c, {
      hookEventName: 'postToolUse',
      sessionId: 'root',
      toolName: 'bash',
      toolArgs: JSON.stringify({ command: `rg pattern_${i}` }),
      toolResult: { resultType: 'failure', textResultForLlm: 'Exit code: 1' }
    });
    f.c.handoff();
  }
  assert.equal(f.state().triggered, false);
  assert.equal(f.state().people.root.loopStreak, 1);

  // Interrupted failure does not increment streak.
  await handleCopilot(f.c, {
    hookEventName: 'postToolUseFailure',
    sessionId: 'root',
    toolName: 'bash',
    toolArgs: { command: 'pnpm test' },
    is_interrupt: true,
    error: 'Interrupted'
  });
  f.c.handoff();
  assert.equal(f.state().triggered, false);

  // Copilot edit / create resets streak.
  await handleCopilot(f.c, {
    hookEventName: 'postToolUse',
    sessionId: 'root',
    toolName: 'create',
    toolArgs: { path: 'fix.js' },
    toolResult: { resultType: 'success', textResultForLlm: 'created' }
  });
  f.c.handoff();
  assert.equal(f.state().people.root.loopStreak, 0);

  // Four identical postToolUseFailure calls break the loop and refuse next preToolUse in stop-now mode.
  let fourth;
  for (let i = 1; i <= 4; i++) {
    fourth = await handleCopilot(f.c, {
      hookEventName: 'postToolUseFailure',
      sessionId: 'root',
      toolName: 'bash',
      toolArgs: { command: 'pnpm test' },
      error: 'Test suite failed on line 10'
    });
    f.c.handoff();
  }
  assert.match(fourth.additionalContext, /Stop repeating.*report the blocker/);
  assert.equal(f.state().triggered, true);
  const blocked = await handleCopilot(f.c, {
    hookEventName: 'preToolUse',
    sessionId: 'root',
    toolName: 'bash',
    toolArgs: { command: 'pnpm test' }
  });
  assert.equal(blocked.permissionDecision, 'deny');
});

test('Copilot CLI: subagentStart/subagentStop attach and finish children, lazy attach works, unattached subagent fails closed', async t => {
  const f = controllerFixture(t, { mode: 'finish' });
  await handleCopilot(f.c, {
    hookEventName: 'userPromptSubmitted',
    sessionId: 'root',
    timestamp: 1000,
    prompt: 'HURRY UP 5m'
  });
  // subagentStart with explicit agentId attaches and prepends helper guidance.
  const started = await handleCopilot(f.c, {
    hookEventName: 'subagentStart',
    sessionId: 'root',
    agentId: 'child-1',
    parentAgentId: 'root',
    agentName: 'explore'
  });
  assert.match(started.additionalContext, /^HURRYUP: You are a helper sharing/);
  assert.deepEqual(
    await handleCopilot(f.c, {
      hookEventName: 'preToolUse',
      sessionId: 'root',
      agentId: 'child-1',
      parentAgentId: 'root',
      toolName: 'view',
      toolArgs: { path: 'a.js' }
    }),
    {}
  );
  // subagentStop finishes child-1 cleanly.
  assert.deepEqual(
    await handleCopilot(f.c, { hookEventName: 'subagentStop', sessionId: 'root', agentId: 'child-1', stopReason: 'end_turn' }),
    {}
  );
  assert.equal(f.state().people['child-1'].active, false);

  // subagentStart omitting agentId still returns helper guidance; child-2 attaches lazily on first preToolUse.
  const anonStart = await handleCopilot(f.c, { hookEventName: 'subagentStart', sessionId: 'root', agentName: 'research' });
  assert.match(anonStart.additionalContext, /^HURRYUP: You are a helper sharing/);
  assert.deepEqual(
    await handleCopilot(f.c, {
      hookEventName: 'preToolUse',
      sessionId: 'root',
      agentId: 'child-2',
      toolName: 'grep',
      toolArgs: { pattern: 'foo' }
    }),
    {}
  );
  assert.equal(f.state().people['child-2'].active, true);

  // Unattached subagent (unknown parent session) fails closed cleanly.
  await assert.rejects(
    handleCopilot(f.c, {
      hookEventName: 'preToolUse',
      sessionId: 'unknown-session',
      agentId: 'orphan-1',
      toolName: 'bash',
      toolArgs: { command: 'ls' }
    }),
    { code: 'not-loaded' }
  );
  assert.equal(hookFailure({ hookEventName: 'preToolUse' }, new Error('unattached')).permissionDecision, 'deny');

  // sessionEnd finishes root and any still-active child-2.
  assert.deepEqual(await handleCopilot(f.c, { hookEventName: 'sessionEnd', sessionId: 'root', reason: 'complete' }), {});
  assert.equal(f.state().people.root.active, false);
  assert.equal(f.state().people['child-2'].active, false);
});

test('Copilot CLI: Persistent mode blocks early voluntary agentStop/stop, settles in wrap-up reserve and never bounces aborts', async t => {
  const f = controllerFixture(t, { mode: 'finish' });
  await handleCopilot(f.c, {
    hookEventName: 'userPromptSubmitted',
    sessionId: 'root',
    timestamp: 1000,
    prompt: 'PERSIST 30m'
  });
  const bounce = await handleCopilot(f.c, {
    hookEventName: 'agentStop',
    sessionId: 'root',
    stopReason: 'end_turn',
    stop_hook_active: false
  });
  assert.equal(bounce.decision, 'block');
  assert.match(bounce.reason, /27m until wrap-up/);
  assert.equal(f.c.active(f.c.require('root')), true);
  f.c.handoff();

  // Inside wrap-up reserve (27m elapsed), stop settles cleanly (also accepts alias `stop`).
  f.advance(27 * 60000);
  const settled = await handleCopilot(f.c, { hookEventName: 'stop', sessionId: 'root', stopReason: 'end_turn' });
  assert.equal(settled.decision, undefined);
  assert.equal(f.c.active(f.c.require('root')), false);

  // Non-voluntary stop settles immediately without bouncing.
  await handleCopilot(f.c, {
    hookEventName: 'userPromptSubmitted',
    sessionId: 'abort-s',
    timestamp: 2000,
    prompt: 'PERSIST 30m'
  });
  const aborted = await handleCopilot(f.c, { hookEventName: 'agentStop', sessionId: 'abort-s', stopReason: 'abort' });
  assert.equal(aborted.decision, undefined);
  assert.equal(f.c.active(f.c.require('abort-s')), false);
});

test(
  'Copilot CLI: untested version produces an informational note without hard-blocking',
  { skip: process.platform === 'win32' },
  async t => {
    const f = envFixture(t);
    const g = installCopilot(f, { version: '1.9.99' });
    const st = status(g.options, g.deps);
    assert.equal(st.registered, true);
    assert.equal(st.hostSupported, false);
    assert.match(st.actions[0], /^UNTESTED CLI VERSION: copilot 1\.9\.99 is installed/);
    assert.equal(uninstall(g.options, g.deps).registered, false);

    // Running program version note also appears in the first postToolUse announcement and never blocks preToolUse.
    const cf = controllerFixture(t);
    const fake = join(cf.dir, 'copilot');
    writeFileSync(fake, '#!/bin/sh\necho "GitHub Copilot CLI Version 1.9.99"\n', { mode: 0o755 });
    cf.c.hostLookup = () => ({ pid: process.pid, executable: fake });
    await handleCopilot(cf.c, {
      hookEventName: 'userPromptSubmitted',
      sessionId: 'root',
      timestamp: 1000,
      prompt: 'HURRY UP 5m\nFix it.'
    });
    assert.deepEqual(
      await handleCopilot(cf.c, { hookEventName: 'preToolUse', sessionId: 'root', toolName: 'bash', toolArgs: { command: 'ls' } }),
      {}
    );
    const post = await handleCopilot(cf.c, {
      hookEventName: 'postToolUse',
      sessionId: 'root',
      toolName: 'bash',
      toolArgs: { command: 'ls' },
      toolResult: { resultType: 'success', textResultForLlm: 'ok' }
    });
    assert.match(
      post.additionalContext,
      /not been tested with copilot 1\.9\.99 \(untested; docs-only contract\).*enforces this limit anyway/
    );
    assert.equal(
      (await handleCopilot(cf.c, { hookEventName: 'preToolUse', sessionId: 'root', toolName: 'hurryup_clock', toolArgs: {} }))
        .permissionDecisionReason,
      formatClock(cf.state())
    );

    // Interpreter executables (e.g. package-manager node) are never probed as Copilot CLI versions.
    const nodeCf = controllerFixture(t);
    nodeCf.c.hostLookup = () => ({ pid: process.pid, executable: process.execPath });
    assert.equal(nodeCf.c.runningVersion(), null);

    // Denied/rejected edit tool results do not count as progress or reset the loop streak.
    const loopCf = controllerFixture(t);
    await handleCopilot(loopCf.c, {
      hookEventName: 'userPromptSubmitted',
      sessionId: 'root',
      timestamp: 1000,
      prompt: 'HURRY UP 5m'
    });
    for (let i = 1; i <= 2; i++) {
      await handleCopilot(loopCf.c, {
        hookEventName: 'postToolUse',
        sessionId: 'root',
        toolUseId: `f-${i}`,
        toolName: 'bash',
        toolArgs: { command: 'pnpm test' },
        toolResult: { resultType: 'failure', textResultForLlm: 'fail' }
      });
    }
    assert.equal(loopCf.state().people.root.loopStreak, 2);
    await handleCopilot(loopCf.c, {
      hookEventName: 'postToolUse',
      sessionId: 'root',
      toolUseId: 'blocked-edit',
      toolName: 'edit',
      toolArgs: { path: 'a.js' },
      toolResult: { resultType: 'denied', textResultForLlm: 'User denied edit' }
    });
    assert.equal(loopCf.state().people.root.loopStreak, 2);
  }
);
