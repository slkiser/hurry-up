import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { install, uninstall, status } from '../installer/lifecycle.mjs';
import { contract } from '../integrations/registry.mjs';
import { foreignHost, GROK_NOT_INSTALLED } from '../integrations/hooks.mjs';
import { respond, foreignLauncher, FOREIGN_HOST_TEXT } from '../integrations/control.mjs';
import { privateTemp } from './private-temp.mjs';

// Grok Build (xai-org/grok-build, checked at 2bdd1d6) runs the hooks in ~/.claude/settings.json by default. Its command-hook
// stdin is HookEventEnvelope::to_hook_json: camelCase keys, snake_case aliases for some (never prompt_id), hook_event_name with
// Claude's PascalCase name and hookEventName with grok's snake_case name, transcript_path to its own updates.jsonl; the runner
// sets GROK_HOOK_EVENT, GROK_HOOK_NAME, GROK_SESSION_ID, GROK_WORKSPACE_ROOT and CLAUDE_PROJECT_DIR.
const SESSION = '0199a2c4-6f1e-7d33-9c1a-5b2e8f4d7a10',
  PROMPT = 'p-3f9c2a';
function grokEvent(event, snake, workspace, transcript, fields = {}, { prompt = true } = {}) {
  const envelope = {
    hookEventName: snake,
    sessionId: SESSION,
    cwd: workspace,
    workspaceRoot: workspace,
    timestamp: '2026-09-30T12:00:00+00:00',
    transcriptPath: transcript,
    ...(prompt ? { promptId: PROMPT } : {}),
    permissionMode: 'default',
    ...fields
  };
  const aliases = {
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
  for (const [camel, alias] of Object.entries(aliases)) if (camel in envelope && !(alias in envelope)) envelope[alias] = envelope[camel];
  envelope.hook_event_name = event;
  return envelope;
}
function fixture(t) {
  const dir = privateTemp('hurryup-foreign-host-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, HOME: dir, USERPROFILE: dir, CLAUDE_CONFIG_DIR: join(dir, 'claude'), HURRYUP_HOME: join(dir, 'state') };
  for (const key of Object.keys(env)) if (key.startsWith('GROK_')) delete env[key];
  const options = { mcp: true, host: 'claude', scope: 'global', project: dir, activation: 'both', mode: 'finish', runtimeConfig: {} };
  const deps = {
    env,
    discovery: () => ({ host: 'claude', version: '2.1.281', available: true, checked: true, contract: contract('claude') })
  };
  const installed = install(options, deps),
    directory = join(env.HURRYUP_HOME, 'installations', installed.installationId);
  const receipt = JSON.parse(readFileSync(join(directory, 'receipt.json'), 'utf8'));
  const config = join(directory, 'installation.json'),
    entry = join(receipt.payload, 'integrations', 'entry.mjs');
  const workspace = join(dir, 'project'),
    transcript = join(dir, '.grok', 'sessions', 'project', SESSION, 'updates.jsonl');
  mkdirSync(workspace);
  mkdirSync(join(dir, '.grok', 'sessions', 'project', SESSION), { recursive: true });
  writeFileSync(
    transcript,
    JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: SESSION,
        update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'HURRYUP 5m\nfix the failing test' } }
      }
    }) + '\n'
  );
  function run(input, extraEnv = {}) {
    return spawnSync(process.execPath, [entry, config], {
      input: JSON.stringify(input),
      encoding: 'utf8',
      env: { ...env, ...extraEnv },
      cwd: workspace,
      timeout: 15000
    });
  }
  const grokEnv = snake => ({
    GROK_HOOK_EVENT: snake,
    GROK_HOOK_NAME: 'claude:hurry-up',
    GROK_SESSION_ID: SESSION,
    GROK_WORKSPACE_ROOT: workspace,
    CLAUDE_PROJECT_DIR: workspace
  });
  return { dir, env, options, deps, directory, config, entry, workspace, transcript, run, grokEnv };
}

test('Claude hooks that Grok Build runs do nothing: no block, no state, no model-visible text (a limit request gets a user note), uninstall unaffected', t => {
  const f = fixture(t),
    ev = (event, snake, fields, o) => [grokEvent(event, snake, f.workspace, f.transcript, fields, o), snake];
  const tool = { toolName: 'run_terminal_command', toolUseId: 'call_01', toolInput: { command: 'npm test' }, toolInputTruncated: false };
  const events = [
    ev('SessionStart', 'session_start', { source: 'startup', modelId: 'grok-code' }, { prompt: false }),
    ev('UserPromptSubmit', 'user_prompt_submit', { prompt: 'HURRYUP 5m\nfix the failing test' }),
    ev('PreToolUse', 'pre_tool_use', tool),
    ev('PostToolUse', 'post_tool_use', {
      ...tool,
      toolResult: { type: 'Bash', output: 'ok', exitCode: 0 },
      toolResultTruncated: false,
      durationMs: 812,
      isBackgrounded: false
    }),
    ev('PostToolUseFailure', 'post_tool_use_failure', {
      ...tool,
      toolUseId: 'call_02',
      error: 'dispatch failed',
      durationMs: 3,
      isInterrupt: false
    }),
    ev('PreToolUse', 'pre_tool_use', {
      toolName: 'hurryup__hurryup_status',
      toolUseId: 'call_03',
      toolInput: { binding: 'x' },
      toolInputTruncated: false
    }),
    ev('SubagentStart', 'subagent_start', { subagentId: 'sub-1', subagentType: 'explore', description: 'look around' }),
    ev('PreToolUse', 'pre_tool_use', { ...tool, toolUseId: 'call_04', subagentType: 'explore' }),
    ev('SubagentStop', 'subagent_stop', {
      phase: 'gate',
      subagentId: 'sub-1',
      subagentType: 'explore',
      stopHookActive: false,
      lastAssistantMessage: 'found it'
    }),
    ev('Stop', 'stop', { reason: 'end_turn', stopHookActive: false, lastAssistantMessage: 'Fixed.' }),
    ev('SessionEnd', 'session_end', { reason: 'prompt_input_exit', turnCount: 1, toolCallCount: 3 }, { prompt: false })
  ];
  for (const [input, snake] of events) {
    const result = f.run(input, f.grokEnv(snake));
    assert.equal(result.status, 0, `${input.hook_event_name}: ${result.stderr}`);
    assert.equal(result.stderr, '', input.hook_event_name);
    // Only the limit request gets a note, for the user (Grok shows a hook systemMessage; it never reaches the model).
    assert.deepEqual(
      JSON.parse(result.stdout),
      input.hook_event_name === 'UserPromptSubmit' ? { systemMessage: GROK_NOT_INSTALLED } : {},
      input.hook_event_name
    );
  }
  assert.equal(existsSync(join(f.directory, 'loaded.json')), false, 'a foreign host never marks the Claude integration as loaded');
  assert.equal(existsSync(join(f.directory, 'runtime')), false, 'no request records, bindings or observations');
  const current = status(f.options, f.deps);
  assert.equal(current.registered, true);
  assert.equal(current.loaded, false);
  assert.equal(current.active, false);
  assert.equal(uninstall(f.options, f.deps).registered, false);
});

test('Grok Build is recognized from its payload alone, and from its environment only when it names this session', t => {
  const f = fixture(t);
  const grok = grokEvent('UserPromptSubmit', 'user_prompt_submit', f.workspace, f.transcript, { prompt: 'HURRYUP 5m' });
  assert.equal(foreignHost(grok, {}), 'grok');
  // Environment-only signal (a future envelope without camelCase keys): the Grok session must be this payload's session.
  const snakeOnly = { hook_event_name: 'PreToolUse', session_id: SESSION, tool_name: 'run_terminal_command', tool_use_id: 'call_01' };
  assert.equal(foreignHost(snakeOnly, f.grokEnv('pre_tool_use')), 'grok');
  assert.deepEqual(JSON.parse(f.run(snakeOnly, f.grokEnv('pre_tool_use')).stdout), {});
  assert.equal(foreignHost({ hook_event_name: 'Stop', session_id: 's', cursor_version: '1.7.0' }, {}), 'cursor');
  // A real Claude Code payload is never taken for a foreign host, even if Grok variables were inherited by the environment.
  const claude = {
    session_id: 'claude-session',
    prompt_id: 'claude-prompt',
    transcript_path: null,
    cwd: f.workspace,
    permission_mode: 'default',
    hook_event_name: 'UserPromptSubmit',
    prompt: 'Ordinary work'
  };
  assert.equal(foreignHost(claude, f.grokEnv('user_prompt_submit')), null);
  const result = f.run(claude, f.grokEnv('user_prompt_submit'));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(join(f.directory, 'loaded.json')), true, 'Claude Code itself is still handled');
  assert.equal(existsSync(join(f.directory, 'runtime', 'bindings')), true);
});

test('before the fix, a Grok prompt would have been blocked: Claude Code identity is still required from Claude Code', t => {
  const f = fixture(t);
  // The same prompt without Grok's markers (as an incomplete Claude Code payload) is refused as before.
  const result = f.run({ hook_event_name: 'UserPromptSubmit', session_id: SESSION, prompt: 'HURRYUP 5m' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).decision, 'block');
});

test('the Hurry Up MCP server that Grok Build starts from ~/.claude.json lists no tools and changes nothing', t => {
  const f = fixture(t),
    installation = JSON.parse(readFileSync(f.config, 'utf8')),
    env = { foreign: foreignLauncher(installation, { GROK_SESSION_ID: SESSION }, '/Users/me/.local/bin/grok') };
  assert.equal(respond({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, installation, env).result.serverInfo.name, 'hurryup');
  assert.deepEqual(respond({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, installation, env).result.tools, []);
  assert.equal(
    respond(
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'hurryup_status', arguments: { binding: 'x' } } },
      installation,
      env
    ).result.content[0].text,
    FOREIGN_HOST_TEXT
  );
  assert.equal(
    respond({ jsonrpc: '2.0', id: 4, method: 'tools/list' }, installation, {}).result.tools.length,
    2,
    'Claude Code still gets its tools'
  );
  // Who launched the server decides; Grok's variables inherited by a Claude Code do not.
  assert.equal(
    foreignLauncher(installation, { GROK_SESSION_ID: SESSION, GROK_HOOK_EVENT: 'pre_tool_use' }, '/opt/homebrew/bin/claude'),
    false
  );
  assert.equal(foreignLauncher(installation, { GROK_SESSION_ID: SESSION }, 'claude'), false);
  assert.equal(
    foreignLauncher(installation, { GROK_SESSION_ID: SESSION, GROK_HOOK_EVENT: 'stop' }, null),
    false,
    'unknown launcher, inherited hook variables'
  );
  assert.equal(foreignLauncher(installation, { GROK_SESSION_ID: SESSION, CLAUDECODE: '1' }, null), false);
  assert.equal(foreignLauncher(installation, { GROK_SESSION_ID: SESSION }, null), true);
  assert.equal(foreignLauncher(installation, {}, '/usr/local/bin/grok'), false, 'no Grok session');
  assert.equal(
    foreignLauncher({ ...installation, host: 'codex' }, { GROK_SESSION_ID: SESSION }, 'grok'),
    false,
    'only the Claude Code server is loaded by Grok'
  );
  assert.equal(existsSync(join(f.directory, 'runtime')), false);
});

test("a foreign envelope without Claude's snake_case aliases is still ignored, never blocked (review)", t => {
  const f = fixture(t);
  const camelOnly = {
    hookEventName: 'user_prompt_submit',
    sessionId: SESSION,
    promptId: PROMPT,
    cwd: f.workspace,
    workspaceRoot: f.workspace,
    timestamp: '2026-09-30T12:00:00+00:00',
    prompt: 'HURRYUP 5m'
  };
  const camelTool = {
    hookEventName: 'pre_tool_use',
    sessionId: SESSION,
    promptId: PROMPT,
    toolName: 'run_terminal_command',
    toolUseId: 'call_09',
    toolInput: { command: 'ls' },
    toolInputTruncated: false
  };
  const cursorOnly = {
    conversation_id: 'c-1',
    generation_id: 'g-1',
    cursor_version: '1.7.2',
    workspace_roots: [f.workspace],
    prompt: 'HURRYUP 5m'
  };
  for (const input of [camelOnly, camelTool, cursorOnly]) {
    const result = f.run(input, input === cursorOnly ? {} : f.grokEnv(input.hookEventName));
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    assert.equal(JSON.parse(result.stdout).hookSpecificOutput, undefined);
    assert.equal(JSON.parse(result.stdout).decision, undefined);
  }
  assert.equal(existsSync(join(f.directory, 'loaded.json')), false);
  assert.equal(existsSync(join(f.directory, 'runtime')), false);
});
