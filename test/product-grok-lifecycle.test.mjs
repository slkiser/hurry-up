import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { handle, hookFailure } from '../integrations/grok.mjs';
import { installedHook } from './product-install.mjs';
import { uninstall, status } from '../installer/lifecycle.mjs';
import { contract } from '../integrations/registry.mjs';
import { hash } from '../src/value.mjs';
import { Controller } from '../integrations/common.mjs';
import { GROK_NOT_INSTALLED } from '../integrations/hooks.mjs';
import { inProcessHook, isolateConfig, observations, testClock, testDirectory } from './product-harness.mjs';

// Grok Build 1.0.45 command-hook stdin, as HookEventEnvelope::to_hook_json writes it (checked against the source and a loopback
// probe of the released binary): camelCase keys, snake_case aliases for some, hook_event_name with the PascalCase name, no
// promptId on tool events, subagentType on every helper event. The installed entry point runs except in the controlled expiry case.
const SNAKE = {
  hookEventName: 'hook_event_name',
  sessionId: 'session_id',
  transcriptPath: 'transcript_path',
  permissionMode: 'permission_mode',
  toolName: 'tool_name',
  toolInput: 'tool_input',
  toolResult: 'tool_response',
  toolUseId: 'tool_use_id',
  durationMs: 'duration_ms',
  isInterrupt: 'is_interrupt'
};
const EVENTS = {
  SessionStart: 'session_start',
  UserPromptSubmit: 'user_prompt_submit',
  PreToolUse: 'pre_tool_use',
  PostToolUse: 'post_tool_use',
  PostToolUseFailure: 'post_tool_use_failure',
  SubagentStart: 'subagent_start',
  SubagentStop: 'subagent_stop',
  Stop: 'stop',
  StopFailure: 'stop_failure',
  StopCancelled: 'stop_cancelled',
  SessionEnd: 'session_end'
};
export function grokPayload(event, session, cwd, fields = {}) {
  const e = {
    hookEventName: EVENTS[event],
    sessionId: session,
    cwd,
    workspaceRoot: cwd,
    timestamp: '2026-09-30T16:08:38.566+00:00',
    permissionMode: 'bypassPermissions',
    ...fields
  };
  for (const [camel, snake] of Object.entries(SNAKE)) if (camel in e && !(snake in e)) e[snake] = e[camel];
  e.hook_event_name = event;
  return e;
}
const ROOT = '01a0f317-e644-7e73-992c-c7bc738bb127',
  CHILD = '01a0f317-e7f2-7cd2-b6ba-83f5330d5fc0',
  PROMPT = '81dd682a-5dcc-4891-bff6-2284363852ad';
export function home(t) {
  const dir = testDirectory(t, 'hurryup-grok-lifecycle-');
  const env = {
    ...process.env,
    HOME: dir,
    USERPROFILE: dir,
    CLAUDE_CONFIG_DIR: join(dir, '.claude'),
    HURRYUP_HOME: join(dir, 'state'),
    HURRY_UP_CONFIG_HOME: isolateConfig(t, dir)
  };
  for (const key of Object.keys(env)) if (key.startsWith('GROK_')) delete env[key];
  delete env.GROK_HOME;
  const work = join(dir, 'work');
  mkdirSync(work);
  return { dir, env, work };
}
export function installFor(h, host, { scope = 'global', mode = 'finish', project = h.work } = {}) {
  const options = { mcp: true, host, scope, project, activation: 'both', mode, runtimeConfig: { mode } };
  const deps = {
    env: h.env,
    discovery: () => ({ host, version: contract(host).versions.at(-1), available: true, checked: true, contract: contract(host) })
  };
  const g = installedHook(options, deps, { cwd: h.work, strict: true });
  const send = (input, extraEnv = {}) =>
    g.send(input, {
      env: {
        ...h.env,
        GROK_HOOK_EVENT: input.hookEventName,
        GROK_SESSION_ID: input.sessionId,
        GROK_WORKSPACE_ROOT: h.work,
        CLAUDE_PROJECT_DIR: h.work,
        ...extraEnv
      }
    });
  const records = observations(g.directory);
  const rows = kind => (existsSync(join(g.directory, 'runtime', 'observations.jsonl')) ? records(kind) : []);
  return { ...g, send, rows };
}
const tool = (id, name = 'read_file', extra = {}) => ({
  toolName: name,
  toolUseId: id,
  toolInput: { target_file: 'TASK.md' },
  toolInputTruncated: false,
  ...extra
});

test('Grok Build: a limit is read at the prompt, announced to the user and, with the first tool result, to the model; helpers share it', t => {
  const h = home(t),
    g = installFor(h, 'grok'),
    p = (event, fields, session = ROOT) => g.send(grokPayload(event, session, h.work, fields));
  const submitted = p('UserPromptSubmit', { promptId: PROMPT, prompt: 'HURRY UP 5m\nread TASK.md and summarize it.' });
  assert.match(submitted.systemMessage, /^HURRYUP: Active limit: 5m/, 'the user sees the announcement as a hook note');
  assert.equal(submitted.hookSpecificOutput, undefined, 'nothing that Grok would discard as model context');
  const first = p('PreToolUse', tool('call_1'));
  assert.equal(first.hookSpecificOutput.permissionDecision, undefined);
  assert.match(first.hookSpecificOutput.additionalContext, /^HURRYUP: Active limit: 5m/, 'the model gets it with the first tool result');
  assert.deepEqual(
    p('PostToolUse', {
      ...tool('call_1'),
      toolResult: { type: 'ReadFile', content: 'Read me.' },
      toolResultTruncated: false,
      durationMs: 1,
      isBackgrounded: false
    }),
    {}
  );
  assert.deepEqual(p('PreToolUse', tool('call_2')), {}, 'announced once');
  // A foreground helper: SubagentStart in the parent session, then the helper's own session.
  assert.deepEqual(
    p('PreToolUse', tool('call_3', 'spawn_subagent', { toolInput: { prompt: 'Look around.', description: 'probe', background: false } })),
    {}
  );
  assert.deepEqual(p('SubagentStart', { subagentId: CHILD, subagentType: 'general-purpose', description: 'probe' }), {});
  assert.deepEqual(p('UserPromptSubmit', { promptId: 'child-prompt', prompt: 'Look around.', subagentType: 'general-purpose' }, CHILD), {});
  const childTool = p('PreToolUse', tool('call_4', 'read_file', { subagentType: 'general-purpose' }), CHILD);
  assert.match(childTool.hookSpecificOutput.additionalContext, /^HURRYUP: You are a helper sharing the user's Hurry Up limit/);
  assert.deepEqual(
    p(
      'SubagentStop',
      {
        promptId: 'child-prompt',
        phase: 'gate',
        subagentId: CHILD,
        subagentType: 'general-purpose',
        stopHookActive: false,
        lastAssistantMessage: 'Found it.'
      },
      CHILD
    ),
    {}
  );
  assert.deepEqual(p('SessionEnd', { reason: 'shutdown', subagentType: 'general-purpose' }, CHILD), {});
  assert.equal(g.rows('attach').length, 1);
  const stop = p('Stop', {
    promptId: PROMPT,
    reason: 'end_turn',
    stopHookActive: false,
    lastAssistantMessage: 'Done.',
    backgroundTasks: [],
    sessionCrons: []
  });
  assert.match(stop.systemMessage, /Elapsed|limit/i);
  assert.deepEqual(p('SessionEnd', { reason: 'shutdown' }), {});
  assert.deepEqual(p('Stop', { reason: 'shutdown', stopHookActive: false }), {}, 'the observe-only shutdown Stop is ignored');
  assert.deepEqual(
    g
      .rows('finish')
      .map(r => r.participant)
      .sort(),
    [hash(CHILD), hash(ROOT)].sort()
  );
  assert.equal(status(g.options, g.deps).active, false);
  assert.equal(uninstall(g.options, g.deps).registered, false);
});

test('Grok Build: stop-and-report refuses task tools after the limit with the reason the model reads; closing a helper stays allowed', async t => {
  const h = home(t),
    g = installFor(h, 'grok', { mode: 'stop-now' }),
    { now, advance } = testClock(),
    send = inProcessHook(g.config, { now, handle, failure: hookFailure }),
    p = (event, fields) => send(grokPayload(event, ROOT, h.work, fields));
  await p('UserPromptSubmit', { promptId: PROMPT, prompt: 'HURRY UP 1s\nread TASK.md.' });
  const early = await p('PreToolUse', tool('call_1'));
  assert.notEqual(early.hookSpecificOutput?.permissionDecision, 'deny');
  advance(1200);
  const late = await p('PreToolUse', tool('call_2', 'run_terminal_command', { toolInput: { command: 'ls' } }));
  assert.equal(late.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(late.hookSpecificOutput.permissionDecisionReason, /^HURRYUP: /);
  assert.equal(
    (await p('PreToolUse', tool('call_3', 'kill_command_or_subagent', { toolInput: { task_id: 'x' } }))).hookSpecificOutput
      ?.permissionDecision,
    undefined
  );
  const refused = (await p('PreToolUse', tool('call_4', 'spawn_subagent', { toolInput: { prompt: 'more', description: 'more' } })))
    .hookSpecificOutput;
  assert.equal(refused.permissionDecision, 'deny');
  // The refused delegation is named whole, after the reminder, within Grok's 256-character reason.
  assert.match(
    refused.permissionDecisionReason,
    /^HURRYUP: reached or exceeded: .* Delegation is refused after the limit; do not start new delegation\.$/
  );
  assert.ok(refused.permissionDecisionReason.length <= 256, refused.permissionDecisionReason);
});

test('Grok Build: a Stop for an earlier prompt that arrives after the next prompt ends that earlier turn, never the current one', t => {
  // Senior review: Stop(A) after the user's prompt B finished B and left A active, so every later tool in the session was denied.
  const h = home(t),
    g = installFor(h, 'grok'),
    p = (event, fields) => g.send(grokPayload(event, ROOT, h.work, fields)),
    B = 'b1d2c3e4-0000-4000-8000-000000000002';
  p('UserPromptSubmit', { promptId: PROMPT, prompt: 'HURRY UP 5m\nread TASK.md and summarize it.' });
  p('PreToolUse', tool('call_1'));
  p('UserPromptSubmit', { promptId: B, prompt: 'HURRY UP 5m\nnow list the files.' });
  p('Stop', {
    promptId: PROMPT,
    reason: 'end_turn',
    stopHookActive: false,
    lastAssistantMessage: 'Done.',
    backgroundTasks: [],
    sessionCrons: []
  });
  const finished = g.rows('finish');
  assert.equal(finished.length, 1);
  assert.equal(new Set(g.rows('capture').map(r => r.root)).size, 2);
  assert.equal(finished[0].root, g.rows('capture')[0].root, 'the earlier turn ended');
  const next = p('PreToolUse', tool('call_2'));
  assert.notEqual(next.hookSpecificOutput?.permissionDecision, 'deny', 'the current turn keeps working');
  assert.deepEqual(
    p('Stop', { promptId: 'unknown-prompt', reason: 'end_turn', stopHookActive: false }),
    {},
    'an unknown prompt ends nothing'
  );
  assert.equal(g.rows('finish').length, 1);
  p('Stop', {
    promptId: B,
    reason: 'end_turn',
    stopHookActive: false,
    lastAssistantMessage: 'Done.',
    backgroundTasks: [],
    sessionCrons: []
  });
  assert.equal(g.rows('finish').length, 2);
  assert.equal(status(g.options, g.deps).active, false);
  assert.equal(uninstall(g.options, g.deps).registered, false, 'nothing is stranded');
});

test("Grok Build: a refused delegation is denied with its own reason, fitted to Grok's 256-character reason; the announcement waits", t => {
  // Senior review: the denial fell back to the announcement ("Active limit: ...") instead of the refusal's reason.
  const h = home(t),
    g = installFor(h, 'grok'),
    p = (event, fields) => g.send(grokPayload(event, ROOT, h.work, fields));
  p('UserPromptSubmit', { promptId: PROMPT, prompt: 'HURRY UP 5m\nread TASK.md and summarize it.' });
  // A single-agent restriction pinned in a legacy receipt is still enforced after the grammar change.
  const c = new Controller(join(g.directory, 'installation.json'));
  c.runtime.store.transaction(c.require(ROOT).root, old => {
    old.grammar = old.reading.grammar = old.state.intent.grammar = 'hurry-up-reading/7';
    old.reading.delegation = old.state.intent.delegation = 'avoid';
    old.digest = hash(old.reading);
    return { value: old };
  });
  const refused = p(
    'PreToolUse',
    tool('call_1', 'spawn_subagent', { toolInput: { prompt: 'Look around.', description: 'probe', background: false } })
  );
  assert.equal(refused.hookSpecificOutput.permissionDecision, 'deny');
  const reason = refused.hookSpecificOutput.permissionDecisionReason;
  assert.match(reason, /Do not start delegation: direct shared child control is unavailable or the user requested a single agent\./);
  assert.doesNotMatch(reason, /Active limit/);
  assert.ok(reason.length <= 256, reason);
  assert.match(
    p('PreToolUse', tool('call_2')).hookSpecificOutput.additionalContext,
    /^HURRYUP: Active limit: 5m/,
    'announced with the next allowed tool'
  );
  // A helper that already stopped is refused because it finished, not with a progress reminder or the announcement.
  p('SubagentStart', { subagentId: CHILD, subagentType: 'general-purpose', description: 'probe' });
  g.send(
    grokPayload('SubagentStop', CHILD, h.work, {
      promptId: 'child-prompt',
      phase: 'gate',
      subagentId: CHILD,
      subagentType: 'general-purpose',
      stopHookActive: false
    })
  );
  const late = g.send(grokPayload('PreToolUse', CHILD, h.work, tool('call_3', 'read_file', { subagentType: 'general-purpose' })));
  assert.equal(late.hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(
    late.hookSpecificOutput.permissionDecisionReason,
    'HURRYUP: This agent has already finished its Hurry Up work. Stop additional task work.'
  );
});
test('Grok Build: a helper started again after it stopped works under the same limit (Astra review)', t => {
  const h = home(t),
    g = installFor(h, 'grok'),
    p = (event, fields, session = ROOT) => g.send(grokPayload(event, session, h.work, fields));
  p('UserPromptSubmit', { promptId: PROMPT, prompt: 'HURRY UP 5m\nuse a helper to read TASK.md.' });
  p('SubagentStart', { subagentId: CHILD, subagentType: 'general-purpose', description: 'probe' });
  p('PreToolUse', tool('call_1', 'read_file', { subagentType: 'general-purpose' }), CHILD);
  p(
    'SubagentStop',
    { promptId: 'child-1', phase: 'gate', subagentId: CHILD, subagentType: 'general-purpose', stopHookActive: false },
    CHILD
  );
  assert.equal(
    p('PreToolUse', tool('call_2', 'read_file', { subagentType: 'general-purpose' }), CHILD).hookSpecificOutput?.permissionDecision,
    'deny',
    'a stopped helper does no work'
  );
  p('SubagentStart', { subagentId: CHILD, subagentType: 'general-purpose', description: 'more' });
  assert.notEqual(
    p('PreToolUse', tool('call_3', 'read_file', { subagentType: 'general-purpose' }), CHILD).hookSpecificOutput?.permissionDecision,
    'deny',
    'started again: it works'
  );
  p(
    'SubagentStop',
    { promptId: 'child-1', phase: 'gate', subagentId: CHILD, subagentType: 'general-purpose', stopHookActive: false },
    CHILD
  );
  p('Stop', { promptId: PROMPT, reason: 'end_turn', stopHookActive: false, lastAssistantMessage: 'Done.' });
  assert.equal(status(g.options, g.deps).active, false, 'it finished again, even with a repeated prompt id');
  assert.equal(uninstall(g.options, g.deps).registered, false);
});

test('Grok Build: an estimated-cost limit is refused with the reason (no per-request usage); status answers through the denial text', t => {
  const h = home(t),
    g = installFor(h, 'grok'),
    p = (event, fields) => g.send(grokPayload(event, ROOT, h.work, fields));
  const submitted = p('UserPromptSubmit', { promptId: PROMPT, prompt: 'HURRY UP $1\nFix the parser.' });
  assert.match(
    submitted.systemMessage,
    /Blocked until resolved: This CLI reports no per-request usage, so an estimated-cost limit cannot be enforced here/
  );
  const denied = p('PreToolUse', tool('call_1'));
  assert.equal(denied.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(denied.hookSpecificOutput.permissionDecisionReason, /cannot be enforced here/);
  assert.ok(denied.hookSpecificOutput.permissionDecisionReason.length <= 256, 'fits the denial reason Grok passes on unclipped');
  const statusCall = p('PreToolUse', tool('call_2', 'hurryup-grok__hurryup_status', { toolInput: {} }));
  assert.equal(statusCall.hookSpecificOutput.permissionDecision, 'deny', 'answered by the hook; the MCP server never runs');
  assert.match(statusCall.hookSpecificOutput.permissionDecisionReason, /cost/i);
});

test('Grok Build: an ordinary prompt adds nothing and blocks nothing; a missing prompt identity blocks only that prompt', t => {
  const h = home(t),
    g = installFor(h, 'grok'),
    p = (event, fields) => g.send(grokPayload(event, ROOT, h.work, fields));
  assert.deepEqual(p('UserPromptSubmit', { promptId: PROMPT, prompt: 'List the files.' }), {});
  assert.deepEqual(p('PreToolUse', tool('call_1')), {});
  assert.deepEqual(
    p('PostToolUse', { ...tool('call_1'), toolResult: {}, toolResultTruncated: false, durationMs: 1, isBackgrounded: false }),
    {}
  );
  assert.equal(p('UserPromptSubmit', { prompt: 'HURRY UP 5m' }).decision, 'block');
});

// Every combination of installations a user can have, with realistic payloads from each CLI.
const claudePayload = (h, event, fields) => ({
  session_id: 'claude-session',
  transcript_path: null,
  cwd: h.work,
  permission_mode: 'default',
  hook_event_name: event,
  ...fields
});
test('installed for Claude Code only: in Grok Build nothing is enforced or recorded, and a limit request gets one note for the user', t => {
  const h = home(t),
    c = installFor(h, 'claude'),
    p = (event, fields) => c.send(grokPayload(event, ROOT, h.work, fields));
  assert.deepEqual(p('UserPromptSubmit', { promptId: PROMPT, prompt: 'HURRY UP 5m\nfix it.' }), {
    systemMessage: GROK_NOT_INSTALLED
  });
  assert.deepEqual(p('UserPromptSubmit', { promptId: 'p2', prompt: 'List the files.' }), {}, 'no note without a limit');
  assert.deepEqual(p('UserPromptSubmit', { promptId: 'p3', prompt: 'HURRY UP 5m', subagentType: 'explore' }), {}, 'none inside a helper');
  assert.deepEqual(p('PreToolUse', tool('call_1')), {});
  assert.deepEqual(p('Stop', { promptId: PROMPT, reason: 'end_turn', stopHookActive: false }), {});
  assert.equal(existsSync(join(c.directory, 'runtime')), false);
  assert.equal(existsSync(join(c.directory, 'loaded.json')), false);
  // Claude Code itself is enforced as before.
  assert.match(
    c.send(claudePayload(h, 'UserPromptSubmit', { prompt_id: 'cp', prompt: 'HURRY UP 5m' })).hookSpecificOutput.additionalContext,
    /^HURRYUP: Active limit/
  );
});

test("installed for Grok Build only: Grok Build is enforced; Claude Code never runs Grok's hooks", t => {
  const h = home(t),
    g = installFor(h, 'grok');
  assert.match(
    g.send(grokPayload('UserPromptSubmit', ROOT, h.work, { promptId: PROMPT, prompt: 'HURRY UP 5m' })).systemMessage,
    /^HURRYUP: Active limit/
  );
  assert.equal(existsSync(join(h.dir, '.claude', 'settings.json')), false, 'nothing registered for Claude Code');
  assert.ok(existsSync(join(h.dir, '.grok', 'hooks', 'hurry-up.json')));
  assert.match(readFileSync(join(h.dir, '.grok', 'config.toml'), 'utf8'), /\[mcp_servers\.hurryup-grok\]/);
});

test("installed for both: in Grok Build only the Grok installation acts (no note, no double count); in Claude Code only Claude's", t => {
  const h = home(t),
    c = installFor(h, 'claude'),
    g = installFor(h, 'grok');
  const prompt = grokPayload('UserPromptSubmit', ROOT, h.work, { promptId: PROMPT, prompt: 'HURRY UP 5m\nfix it.' });
  // Grok runs both hook sets for the same event.
  assert.deepEqual(c.send(prompt), {}, 'the Claude Code hook stays silent: Grok Build has its own installation');
  assert.match(g.send(prompt).systemMessage, /^HURRYUP: Active limit: 5m/);
  const pre = grokPayload('PreToolUse', ROOT, h.work, tool('call_1'));
  assert.deepEqual(c.send(pre), {});
  assert.match(g.send(pre).hookSpecificOutput.additionalContext, /^HURRYUP: Active limit/);
  assert.equal(g.rows('capture').length, 1);
  assert.equal(existsSync(join(c.directory, 'runtime')), false, 'the Claude installation records nothing');
  // Claude Code runs only its own hooks.
  assert.match(
    c.send(claudePayload(h, 'UserPromptSubmit', { prompt_id: 'cp', prompt: 'HURRY UP 5m' })).hookSpecificOutput.additionalContext,
    /^HURRYUP: Active limit/
  );
  assert.equal(g.rows('capture').length, 1, 'the Grok installation never sees Claude Code');
});

test('scopes: a Grok Build project installation silences the note only inside that project; Grok project hooks live in .grok', t => {
  const h = home(t),
    c = installFor(h, 'claude'),
    g = installFor(h, 'grok', { scope: 'project' });
  assert.ok(g.installed.paths.some(p => p === join(h.work, '.grok', 'hooks', 'hurry-up.json')));
  assert.ok(g.installed.paths.some(p => p === join(h.work, '.grok', 'config.toml')));
  const limit = cwd => c.send(grokPayload('UserPromptSubmit', ROOT, cwd, { promptId: PROMPT, prompt: 'HURRY UP 5m' }));
  assert.deepEqual(limit(join(h.work, 'src')), {}, 'inside the project');
  assert.deepEqual(limit(h.dir), { systemMessage: GROK_NOT_INSTALLED }, 'outside it');
  assert.equal(uninstall(g.options, g.deps).registered, false);
  for (const p of g.installed.paths) assert.equal(existsSync(p), false, p);
  const launcher = join(h.dir, '.hurry-up', 'bin', 'hurry-up.mjs');
  assert.ok(c.installed.paths.includes(launcher) && existsSync(launcher), 'Claude still owns the shared session launcher');
});

test('Grok Build: a new prompt ends a turn the user cancelled; a turn Grok starts when background work finishes continues the request', t => {
  // Grok 1.0.45: typing while it works cancels the turn and sends the new prompt, with no Stop for the old one. A finished
  // background task starts a turn whose promptId is task-completed-<id>.
  const h = home(t),
    g = installFor(h, 'grok'),
    p = (event, fields) => g.send(grokPayload(event, ROOT, h.work, fields));
  p('UserPromptSubmit', { promptId: PROMPT, prompt: 'HURRY UP 5m\nread TASK.md and summarize it.' });
  p('Stop', {
    promptId: PROMPT,
    reason: 'end_turn',
    stopHookActive: false,
    backgroundTasks: [{ id: 'bg1', type: 'shell', status: 'running', command: 'sleep 3' }],
    sessionCrons: []
  });
  assert.equal(g.rows('finish').length, 1);
  p('UserPromptSubmit', { promptId: 'task-completed-bg1', prompt: '<system-reminder>\nBackground task "sleep" completed' });
  assert.equal(g.rows('capture').length, 1, 'no new request was read');
  const woken = p('PreToolUse', tool('call_1'));
  assert.match(woken.hookSpecificOutput.additionalContext, /^HURRYUP: Active limit: 5m/, 'working again under the same limit');
  p('Stop', { promptId: PROMPT, reason: 'end_turn', stopHookActive: false, backgroundTasks: [], sessionCrons: [] });
  assert.equal(g.rows('finish').length, 1, 'a repeated Stop of the earlier turn does not end the continued one');
  p('UserPromptSubmit', { promptId: 'c0ffee00-0000-4000-8000-000000000003', prompt: 'Ordinary work' });
  assert.equal(g.rows('finish').length, 2, 'the cancelled turn ended');
  assert.equal(status(g.options, g.deps).active, false);
});
