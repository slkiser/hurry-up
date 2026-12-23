import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { install, uninstall, status } from '../installer/lifecycle.mjs';
import { handle as handleGrok, hookFailure } from '../integrations/grok.mjs';
import { formatClock } from '../src/core.mjs';
import { eventController, eventHome, eventHook } from './product-install.mjs';

const envFixture = t => eventHome(t, 'cursor');
const controllerFixture = (t, options) => eventController(t, 'cursor', '2026.10.01-e373342', 'conv-1', options);

const baseCursor = (fields = {}) => ({
  conversation_id: 'conv-1',
  generation_id: 'gen-1',
  cursor_version: '2026.10.01-e373342',
  workspace_roots: ['/w'],
  ...fields
});

test('Cursor Agents Window: install/uninstall of .cursor/hooks.json preserves pre-existing user hooks and version: 1', t => {
  const f = envFixture(t);
  const hooksFile = join(f.work, '.cursor', 'hooks.json');
  mkdirSync(join(f.work, '.cursor'), { recursive: true });
  writeFileSync(
    hooksFile,
    JSON.stringify(
      {
        version: 1,
        hooks: {
          afterFileEdit: [{ command: '.cursor/hooks/format.sh', timeout: 15 }],
          preToolUse: [{ command: '.cursor/hooks/user-guard.sh', matcher: 'Shell' }]
        }
      },
      null,
      2
    ) + '\n'
  );

  const g = eventHook(f, 'cursor', { scope: 'project' });
  assert.equal(g.installed.registered, true);
  const afterInstall = JSON.parse(readFileSync(hooksFile, 'utf8'));
  assert.equal(afterInstall.version, 1);
  assert.deepEqual(afterInstall.hooks.afterFileEdit, [{ command: '.cursor/hooks/format.sh', timeout: 15 }]);
  assert.equal(afterInstall.hooks.preToolUse.length, 2);
  assert.equal(afterInstall.hooks.preToolUse[0].command, '.cursor/hooks/user-guard.sh');
  assert.match(afterInstall.hooks.preToolUse[1].command, /entry\.mjs.*preToolUse$/);
  assert.equal(afterInstall.hooks.stop[0].loop_limit, 60);
  for (const event of [
    'beforeSubmitPrompt',
    'preToolUse',
    'beforeShellExecution',
    'beforeMCPExecution',
    'postToolUse',
    'postToolUseFailure',
    'subagentStart',
    'subagentStop',
    'stop',
    'sessionEnd'
  ])
    assert.ok(
      afterInstall.hooks[event]?.some(h => h.command.includes('entry.mjs')),
      event
    );

  const mcpFile = join(f.work, '.cursor', 'mcp.json');
  assert.ok(existsSync(mcpFile));
  assert.ok(JSON.parse(readFileSync(mcpFile, 'utf8')).mcpServers['hurryup-cursor']);
  assert.ok(existsSync(join(f.work, '.cursor', 'skills', 'hurry-up', 'SKILL.md')));

  // Idempotent reinstall and clean uninstall leaving user hooks intact.
  assert.equal(install(g.options, g.deps).registered, true);
  assert.equal(uninstall(g.options, g.deps).registered, false);
  assert.equal(existsSync(hooksFile), true, 'pre-existing hooks.json is kept');
  const afterUninstall = JSON.parse(readFileSync(hooksFile, 'utf8'));
  assert.equal(afterUninstall.version, 1);
  assert.deepEqual(afterUninstall.hooks.afterFileEdit, [{ command: '.cursor/hooks/format.sh', timeout: 15 }]);
  assert.deepEqual(afterUninstall.hooks.preToolUse, [{ command: '.cursor/hooks/user-guard.sh', matcher: 'Shell' }]);
  assert.doesNotMatch(readFileSync(hooksFile, 'utf8'), /entry\.mjs/);
  assert.equal(existsSync(mcpFile), false);
});

test('Cursor Agents Window: beforeSubmitPrompt, preToolUse, beforeShellExecution, beforeMCPExecution, clock/status and untested cursor_version note', async t => {
  const f = controllerFixture(t, { mode: 'stop-now' });
  const submitted = await handleGrok(
    f.c,
    baseCursor({
      hook_event_name: 'beforeSubmitPrompt',
      cursor_version: '2.9.99',
      prompt: 'HURRY UP 1m\ninspect repo.'
    })
  );
  assert.deepEqual(submitted, { continue: true });

  // preToolUse and beforeShellExecution return explicit { permission: 'allow' } before limit.
  assert.deepEqual(
    await handleGrok(
      f.c,
      baseCursor({ hook_event_name: 'preToolUse', tool_name: 'Read', tool_use_id: 't1', tool_input: { path: 'a.js' } })
    ),
    { permission: 'allow' }
  );
  assert.deepEqual(await handleGrok(f.c, baseCursor({ hook_event_name: 'beforeShellExecution', command: 'ls -la', cwd: '/w' })), {
    permission: 'allow'
  });

  // Announcement + untested cursor_version note arrive on first postToolUse via additional_context.
  const post = await handleGrok(
    f.c,
    baseCursor({
      hook_event_name: 'postToolUse',
      tool_name: 'Read',
      tool_use_id: 't1',
      tool_input: { path: 'a.js' },
      tool_output: '{"ok":true}'
    })
  );
  f.c.handoff();
  assert.match(post.additional_context, /^HURRYUP: Active limit: 1m/);
  assert.match(post.additional_context, /not been tested with cursor 2\.9\.99 .* enforces this limit anyway/);

  // Local hurryup_clock and hurryup_status answered via preToolUse (MCP: prefix) and beforeMCPExecution.
  const clk = await handleGrok(
    f.c,
    baseCursor({ hook_event_name: 'preToolUse', tool_name: 'MCP:hurryup_clock', tool_use_id: 't2', tool_input: {} })
  );
  assert.equal(clk.permission, 'deny');
  assert.equal(clk.agent_message, formatClock(f.state()));

  const mcpStatus = await handleGrok(
    f.c,
    baseCursor({
      hook_event_name: 'beforeMCPExecution',
      tool_name: 'hurryup_status',
      tool_input: '{}',
      mcp_server_name: 'hurryup-cursor'
    })
  );
  assert.equal(mcpStatus.permission, 'deny');
  assert.match(mcpStatus.agent_message, /Elapsed/i);

  // After limit in stop-now mode, both preToolUse and beforeShellExecution deny with user_message + agent_message.
  f.advance(60001);
  const deniedTool = await handleGrok(
    f.c,
    baseCursor({ hook_event_name: 'preToolUse', tool_name: 'Write', tool_use_id: 't3', tool_input: { path: 'x.js' } })
  );
  assert.equal(deniedTool.permission, 'deny');
  assert.match(deniedTool.agent_message, /^HURRYUP: /);
  assert.equal(deniedTool.user_message, deniedTool.agent_message);

  const deniedShell = await handleGrok(f.c, baseCursor({ hook_event_name: 'beforeShellExecution', command: 'pnpm test', cwd: '/w' }));
  assert.equal(deniedShell.permission, 'deny');
  assert.match(deniedShell.agent_message, /^HURRYUP: /);

  // hookFailure returns Cursor schema for Cursor events.
  assert.equal(hookFailure({ hook_event_name: 'beforeShellExecution' }, new Error('boom')).permission, 'deny');
  assert.equal(hookFailure({ hook_event_name: 'beforeSubmitPrompt' }, new Error('boom')).continue, false);
});

test('Cursor Agents Window: postToolUseFailure loop guard catches repeated failures, distinguishes commands and ignores is_interrupt', async t => {
  const f = controllerFixture(t, { mode: 'stop-now' });
  await handleGrok(f.c, baseCursor({ hook_event_name: 'beforeSubmitPrompt', prompt: 'HURRY UP 10m\nfix tests.' }));
  // Claim announcement on first postToolUse.
  await handleGrok(
    f.c,
    baseCursor({ hook_event_name: 'postToolUse', tool_name: 'Read', tool_use_id: 'init', tool_input: {}, tool_output: '{}' })
  );
  f.c.handoff();

  // Four distinct commands failing must not trigger loop guard.
  for (let i = 1; i <= 4; i++) {
    await handleGrok(
      f.c,
      baseCursor({
        hook_event_name: 'postToolUseFailure',
        tool_name: 'Shell',
        tool_use_id: `diff-${i}`,
        tool_input: { command: `rg sym_${i}` },
        error_message: 'Exit code 1',
        failure_type: 'error',
        is_interrupt: false
      })
    );
    f.c.handoff();
  }
  assert.equal(f.state().triggered, false);
  assert.equal(f.state().people['conv-1'].loopStreak, 1);

  // User interrupt failures do not advance streak.
  for (let i = 1; i <= 4; i++) {
    await handleGrok(
      f.c,
      baseCursor({
        hook_event_name: 'postToolUseFailure',
        tool_name: 'Shell',
        tool_use_id: `int-${i}`,
        tool_input: { command: 'pnpm test' },
        error_message: 'Cancelled',
        is_interrupt: true
      })
    );
    f.c.handoff();
  }
  assert.equal(f.state().triggered, false);

  // Four identical failures break the loop and trigger stop-now refusal.
  let last;
  for (let i = 1; i <= 4; i++) {
    last = await handleGrok(
      f.c,
      baseCursor({
        hook_event_name: 'postToolUseFailure',
        tool_name: 'Shell',
        tool_use_id: `same-${i}`,
        tool_input: { command: 'pnpm test' },
        error_message: 'AssertionError in test.mjs:42',
        failure_type: 'error',
        is_interrupt: false
      })
    );
    f.c.handoff();
  }
  assert.match(last.additional_context, /Stop repeating.*report the blocker/);
  assert.equal(f.state().triggered, true);
  const refused = await handleGrok(
    f.c,
    baseCursor({ hook_event_name: 'preToolUse', tool_name: 'Shell', tool_use_id: 'after', tool_input: { command: 'pnpm test' } })
  );
  assert.equal(refused.permission, 'deny');
});

test('Cursor Agents Window: subagentStart attaches or denies helpers, child shares limit, subagentStop finishes child', async t => {
  const f = controllerFixture(t, { mode: 'finish' });
  await handleGrok(f.c, baseCursor({ hook_event_name: 'beforeSubmitPrompt', prompt: 'HURRY UP 1m' }));

  const allowed = await handleGrok(
    f.c,
    baseCursor({
      hook_event_name: 'subagentStart',
      subagent_id: 'sub-1',
      subagent_type: 'explore',
      parent_conversation_id: 'conv-1',
      tool_call_id: 'tc-1'
    })
  );
  assert.deepEqual(allowed, { permission: 'allow' });
  assert.equal(f.state().people['sub-1'].active, true);

  // Child tool runs under shared limit and receives helper announcement via additional_context.
  assert.deepEqual(
    await handleGrok(
      f.c,
      baseCursor({
        conversation_id: 'sub-1',
        hook_event_name: 'preToolUse',
        tool_name: 'Read',
        tool_use_id: 'sub-t1',
        tool_input: { path: 'a.js' }
      })
    ),
    { permission: 'allow' }
  );
  const childPost = await handleGrok(
    f.c,
    baseCursor({
      conversation_id: 'sub-1',
      hook_event_name: 'postToolUse',
      tool_name: 'Read',
      tool_use_id: 'sub-t1',
      tool_input: { path: 'a.js' },
      tool_output: '{"ok":true}'
    })
  );
  assert.match(childPost.additional_context, /^HURRYUP: You are a helper sharing/);

  // subagentStop finishes sub-1 cleanly.
  assert.deepEqual(
    await handleGrok(
      f.c,
      baseCursor({ conversation_id: 'sub-1', hook_event_name: 'subagentStop', subagent_id: 'sub-1', status: 'completed' })
    ),
    {}
  );
  assert.equal(f.state().people['sub-1'].active, false);

  // After limit, new subagentStart is denied with user_message.
  f.advance(60001);
  const blocked = await handleGrok(
    f.c,
    baseCursor({
      hook_event_name: 'subagentStart',
      subagent_id: 'sub-2',
      subagent_type: 'generalPurpose',
      parent_conversation_id: 'conv-1',
      tool_call_id: 'tc-2'
    })
  );
  assert.equal(blocked.permission, 'deny');
  assert.match(blocked.user_message, /Delegation is refused/);
  assert.equal(f.state().people['sub-2'], undefined);
});

test('Cursor Agents Window: Persistent stop returns followup_message, auto-submitted prompt keeps root clock, wrap-up and aborts settle', async t => {
  const f = controllerFixture(t, { mode: 'finish' });
  await handleGrok(f.c, baseCursor({ hook_event_name: 'beforeSubmitPrompt', prompt: 'PERSIST 30m' }));
  const originalRoot = f.c.require('conv-1').root;

  // Early voluntary stop returns followup_message and keeps root active.
  const bounced = await handleGrok(f.c, baseCursor({ hook_event_name: 'stop', status: 'completed', loop_count: 0 }));
  assert.match(bounced.followup_message, /27m until wrap-up/);
  assert.equal(f.c.active(f.c.require('conv-1')), true);
  f.c.handoff();

  // Cursor auto-submits followup_message as beforeSubmitPrompt with a new generation_id -> keeps exact same root!
  assert.deepEqual(
    await handleGrok(f.c, baseCursor({ hook_event_name: 'beforeSubmitPrompt', generation_id: 'gen-2', prompt: bounced.followup_message })),
    { continue: true }
  );
  assert.deepEqual(f.c.require('conv-1').root, originalRoot, 'follow-up continues the original root without resetting the clock');

  // Inside wrap-up reserve (27m elapsed), stop settles cleanly.
  f.advance(27 * 60000);
  assert.deepEqual(
    await handleGrok(f.c, baseCursor({ hook_event_name: 'stop', generation_id: 'gen-2', status: 'completed', loop_count: 1 })),
    {}
  );
  assert.equal(f.c.active(f.c.require('conv-1')), false);

  // Aborted / errored stops never return followup_message.
  for (const statusValue of ['aborted', 'error']) {
    const conv = `conv-${statusValue}`;
    await handleGrok(
      f.c,
      baseCursor({
        conversation_id: conv,
        generation_id: 'g1',
        hook_event_name: 'beforeSubmitPrompt',
        prompt: 'PERSIST 30m'
      })
    );
    assert.deepEqual(
      await handleGrok(f.c, baseCursor({ conversation_id: conv, generation_id: 'g1', hook_event_name: 'stop', status: statusValue })),
      {}
    );
    assert.equal(f.c.active(f.c.require(conv)), false);
  }
});

test('Cursor + Grok dual install: Grok Terminal UI loading .cursor/hooks.json stays silent so limits are never counted twice', async t => {
  const f = envFixture(t);
  const g = eventHook(f, 'grok', { scope: 'global' });
  const c = eventHook(f, 'cursor', { scope: 'global' });

  // Grok TUI envelope sent to BOTH hooks: cursor stays silent, grok acts.
  const grokPrompt = {
    hookEventName: 'user_prompt_submit',
    hook_event_name: 'UserPromptSubmit',
    sessionId: 'grok-sess',
    session_id: 'grok-sess',
    promptId: 'p1',
    cwd: f.work,
    workspaceRoot: f.work,
    prompt: 'HURRY UP 5m'
  };
  assert.deepEqual(c.send(grokPrompt), {}, 'cursor install ignores Grok TUI envelope when grok is installed');
  assert.match(g.send(grokPrompt).systemMessage, /^HURRYUP: Active limit: 5m/);

  // Cursor Agents Window envelope sent to cursor install acts normally.
  assert.deepEqual(
    c.send(baseCursor({ hook_event_name: 'beforeSubmitPrompt', cwd: f.work, workspace_roots: [f.work], prompt: 'HURRY UP 5m' })),
    { continue: true }
  );
  assert.deepEqual(c.send(baseCursor({ hook_event_name: 'sessionEnd', reason: 'completed' })), {});
  assert.deepEqual(g.send({ ...grokPrompt, hookEventName: 'session_end', hook_event_name: 'SessionEnd', reason: 'shutdown' }), {});
  assert.equal(status(c.options, c.deps).active, false);
  assert.equal(status(g.options, g.deps).active, false);
  assert.equal(uninstall(c.options, c.deps).registered, false);
  assert.equal(uninstall(g.options, g.deps).registered, false);

  // Whitespace-modified PERSIST: follow-up on Cursor still continues the active Persistent request without asking.
  const cf = controllerFixture(t);
  await handleGrok(cf.c, baseCursor({ hook_event_name: 'beforeSubmitPrompt', prompt: 'PERSIST 30m' }));
  const stopped = await handleGrok(cf.c, baseCursor({ hook_event_name: 'stop', status: 'completed' }));
  assert.match(stopped.followup_message, /^PERSIST:/);
  await handleGrok(
    cf.c,
    baseCursor({ hook_event_name: 'beforeSubmitPrompt', generation_id: 'g-trimmed', prompt: `  ${stopped.followup_message}  ` })
  );
  assert.equal(cf.c.runtime.receipt(cf.c.require('conv-1').root).awaiting, false);
  assert.equal(cf.state().intent.persistent, true);
});
