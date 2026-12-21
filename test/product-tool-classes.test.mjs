import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Controller, operation, HOST_TOOLS } from '../integrations/common.mjs';
import { hook } from '../integrations/hooks.mjs';
import { createPlugin } from '../integrations/opencode.mjs';
import { handle as handleGrok } from '../integrations/grok.mjs';
import { handle as handleAntigravity } from '../integrations/antigravity.mjs';
import { handle as handleCopilot } from '../integrations/copilot.mjs';
import { contract, HOSTS } from '../integrations/registry.mjs';
import { capturePi, deterministicFixture, fakeTool } from './product-harness.mjs';

// Explicit per-host tool classes. Every delegation, messaging, resume or re-tasking tool of each checked host is delegation;
// helper-stopping tools are closing work; a tool that only loads other tools is a status read; anything else is ordinary task
// work. A name is classified only on its own host.
const CLASSES = {
  claude: {
    delegate: ['Agent', 'Task', 'Workflow', 'RunWorkflow', 'SendMessage', 'TeamCreate'],
    close: ['TaskStop', 'KillShell', 'KillBash'],
    status: ['ToolSearch'],
    task: ['Read', 'Bash', 'TaskOutput', 'ListAgents', 'send_message', 'subagent']
  },
  codex: {
    delegate: ['spawn_agent', 'send_input', 'send_message', 'followup_task', 'resume_agent'],
    close: ['close_agent', 'interrupt_agent'],
    task: ['exec_command', 'wait', 'wait_agent', 'list_agents', 'Agent', 'task']
  },
  opencode: { delegate: ['task', 'subagent'], close: [], task: ['bash', 'read', 'Task', 'todowrite', 'shell', 'execute', 'Subagent'] },
  pi: { delegate: ['subagent'], close: [], task: ['bash', 'read', 'task', 'subagent_fork'] },
  grok: {
    delegate: ['spawn_subagent', 'workflow', 'scheduler_create'],
    close: ['kill_command_or_subagent', 'scheduler_delete'],
    task: ['read_file', 'run_terminal_command', 'get_command_or_subagent_output', 'scheduler_list', 'monitor', 'Agent', 'Task']
  },
  antigravity: {
    delegate: ['invoke_subagent', 'send_message', 'schedule'],
    close: ['manage_subagents'],
    task: ['run_command', 'view_file', 'define_subagent', 'manage_task', 'ask_question', 'Agent', 'subagent']
  },
  copilot: {
    delegate: ['task', 'Agent', 'Task', 'write_agent'],
    close: [],
    task: ['bash', 'view', 'edit', 'create', 'read_agent', 'list_agents', 'spawn_subagent']
  },
  cursor: {
    delegate: ['Task'],
    close: [],
    task: ['Shell', 'Read', 'Write', 'Grep', 'Delete', 'Agent', 'spawn_subagent']
  }
};
test('every host has an explicit tool classification, and names are matched exactly on their own host only', () => {
  assert.deepEqual(Object.keys(HOST_TOOLS).sort(), [...HOSTS].sort());
  for (const [host, classes] of Object.entries(CLASSES)) {
    assert.deepEqual([...HOST_TOOLS[host].delegate].sort(), [...classes.delegate].sort(), host);
    assert.deepEqual([...HOST_TOOLS[host].close].sort(), [...classes.close].sort(), host);
    assert.deepEqual([...(HOST_TOOLS[host].status ?? [])].sort(), [...(classes.status ?? [])].sort(), host);
    for (const [kind, names] of Object.entries(classes))
      for (const name of names) assert.equal(operation(host, name), kind, `${host} ${name}`);
  }
  assert.equal(operation('pi', 'SUBAGENT'), 'task', 'case-sensitive: an unknown spelling is not a checked host tool');
  assert.throws(() => operation('unknown', 'Agent'), /Unknown host/);
});

const setup = (t, host, mode) => deterministicFixture(t, host, 'tools', { mode, home: true });
const PROMPT = 'HURRY UP 1m\nFix the parser.';
// One driver per host: capture the prompt through the adapter's own callbacks, then offer a tool call by its native name.
const DRIVERS = {
  async codex(t, f) {
    return commandHook(t, 'codex', f);
  },
  async claude(t, f) {
    return commandHook(t, 'claude', f);
  },
  async opencode(t, f) {
    const calls = [];
    const client = {
      session: {
        get: async ({ path }) => ({ data: { id: path.id } }),
        messages: async () => ({
          data: [{ info: { role: 'assistant', id: 'a', parentID: 'turn' }, parts: calls.map(callID => ({ type: 'tool', callID })) }]
        }),
        abort: async () => ({}),
        status: async () => ({ data: {} })
      }
    };
    const hooks = await createPlugin({ client }, f.config, fakeTool(), f.options);
    t.after(() => hooks.dispose());
    await hooks['chat.message'](
      { sessionID: 'root', model: { providerID: 'fixture', modelID: 'model' } },
      { message: { id: 'turn' }, parts: [{ type: 'text', text: f.prompt ?? PROMPT }] }
    );
    return async (callID, tool, args = {}) => {
      calls.push(callID);
      try {
        await hooks['tool.execute.before']({ sessionID: 'root', callID, tool }, { args });
        return true;
      } catch {
        return false;
      }
    };
  },
  async pi(t, f) {
    const { handlers, context } = capturePi(t, f);
    handlers.input({ text: f.prompt ?? PROMPT, source: 'interactive' }, context);
    await handlers.before_agent_start({ prompt: f.prompt ?? PROMPT }, context);
    return async (id, name, args = {}) => !(await handlers.tool_call({ toolName: name, toolCallId: id, input: args }, context))?.block;
  },
  async grok(t, f) {
    const c = new Controller(f.config, f.options),
      base = {
        hookEventName: 'user_prompt_submit',
        sessionId: 'root',
        cwd: process.cwd(),
        workspaceRoot: process.cwd(),
        timestamp: 't',
        permissionMode: 'default'
      };
    await handleGrok(c, { ...base, hook_event_name: 'UserPromptSubmit', promptId: 'turn', prompt: f.prompt ?? PROMPT });
    return async (id, name, args = {}) =>
      (
        await handleGrok(c, {
          ...base,
          hookEventName: 'pre_tool_use',
          hook_event_name: 'PreToolUse',
          toolName: name,
          tool_name: name,
          toolUseId: id,
          tool_use_id: id,
          toolInput: args,
          toolInputTruncated: false
        })
      ).hookSpecificOutput?.permissionDecision !== 'deny';
  },
  async antigravity(t, f) {
    const c = new Controller(f.config, f.options),
      transcript = join(f.config.directory, 'transcript_full.jsonl'),
      base = {
        conversationId: 'root',
        workspacePaths: [process.cwd()],
        transcriptPath: transcript,
        artifactDirectoryPath: '/w/a',
        modelName: 'gemini-3.1-pro-low'
      };
    writeFileSync(
      transcript,
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        content: `<USER_REQUEST>\n${f.prompt ?? PROMPT}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-10-05T02:29:55+02:00.\n</ADDITIONAL_METADATA>`
      }) + '\n'
    );
    await handleAntigravity(c, { ...base, hook_event_name: 'PreInvocation', invocationNum: 0, initialNumSteps: 1 });
    let step = 1;
    return async (id, name, args = {}) =>
      (await handleAntigravity(c, { ...base, hook_event_name: 'PreToolUse', toolCall: { name, args }, stepIdx: step++ })).decision !==
      'deny';
  },
  async copilot(t, f) {
    const c = new Controller(f.config, f.options),
      base = { sessionId: 'root', cwd: process.cwd(), timestamp: 1000 };
    await handleCopilot(c, { ...base, hookEventName: 'userPromptSubmitted', prompt: f.prompt ?? PROMPT });
    return async (id, name, args = {}) =>
      (await handleCopilot(c, { ...base, hookEventName: 'preToolUse', toolName: name, toolUseId: id, toolArgs: args }))
        .permissionDecision !== 'deny';
  },
  async cursor(t, f) {
    const c = new Controller(f.config, f.options),
      base = {
        conversation_id: 'root',
        generation_id: 'turn',
        cursor_version: contract('cursor').versions[0],
        workspace_roots: [process.cwd()]
      };
    await handleGrok(c, { ...base, hook_event_name: 'beforeSubmitPrompt', prompt: f.prompt ?? PROMPT });
    return async (id, name, args = {}) =>
      (await handleGrok(c, { ...base, hook_event_name: 'preToolUse', tool_name: name, tool_use_id: id, tool_input: args })).permission !==
      'deny';
  }
};
async function commandHook(t, host, f) {
  const c = new Controller(f.config, f.options),
    base = { session_id: 'root', ...(host === 'codex' ? { turn_id: 'turn' } : { prompt_id: 'turn' }) };
  await hook(c, { ...base, hook_event_name: 'UserPromptSubmit', prompt: f.prompt ?? PROMPT });
  return async (id, name, args = {}) =>
    (await hook(c, { ...base, hook_event_name: 'PreToolUse', tool_name: name, tool_use_id: id, tool_input: args })).hookSpecificOutput
      ?.permissionDecision !== 'deny';
}
// Codex hooks name a namespaced tool as namespace + name.
const native = (host, name) =>
  host === 'codex'
    ? ({
        spawn_agent: 'collaborationspawn_agent',
        followup_task: 'collaborationfollowup_task',
        send_input: 'multi_agent_v1send_input',
        close_agent: 'multi_agent_v1.close_agent'
      }[name] ?? name)
    : name;

for (const host of HOSTS) {
  test(`${host}: after the limit in nudge mode every delegation, messaging and resume tool is refused; ordinary work continues`, async t => {
    const f = setup(t, host, 'finish'),
      tryTool = await DRIVERS[host](t, f);
    f.advance(60001);
    for (const name of CLASSES[host].delegate)
      assert.equal(await tryTool(`late-${name}`, native(host, name)), false, `${host} ${name} must be refused after the limit`);
    assert.equal(await tryTool('late-work', CLASSES[host].task[0]), true, 'nudge admits current task work');
  });
  test(`${host}: after the limit in stop-and-report mode helper-stopping tools stay allowed; task work is refused`, async t => {
    const f = setup(t, host, 'stop-now'),
      tryTool = await DRIVERS[host](t, f);
    f.advance(60001);
    for (const name of CLASSES[host].close)
      assert.equal(await tryTool(`close-${name}`, native(host, name)), true, `${host} ${name} closes a helper`);
    // Claude Code 2.1.310 defers TaskStop and MCP tools (Hurry Up's status among them) behind ToolSearch, also behind a custom
    // ANTHROPIC_BASE_URL (since 2.1.304): loading one is allowed, and the tool loaded is judged when it is called.
    for (const name of CLASSES[host].status ?? [])
      assert.equal(await tryTool(`load-${name}`, native(host, name)), true, `${host} ${name} only loads tools`);
    assert.equal(await tryTool('late-work', CLASSES[host].task[0]), false, 'stop-and-report refuses task work');
  });
}

const shells = {
  claude: 'Bash',
  codex: 'exec_command',
  grok: 'run_terminal_command',
  cursor: 'Shell',
  copilot: 'bash',
  antigravity: 'run_command',
  opencode: 'bash',
  pi: 'bash'
};
for (const host of HOSTS)
  test(host + ': arm, clock and current status through native callbacks and the launcher', async t => {
    const f = setup(t, host);
    f.prompt = '/hurry-up fix the tests in ten minutes';
    const tryTool = await DRIVERS[host](t, f);
    const field = host === 'codex' ? 'cmd' : host === 'antigravity' ? 'CommandLine' : 'command';
    let seq = 0;
    const shell = command => tryTool('call-' + ++seq, shells[host], { [field]: command });
    const call = async (...args) => {
      const input = { [field]: 'hurry-up ' + args.join(' ') };
      assert.equal(await tryTool('call-' + ++seq, shells[host], input), true);
      const passed = input[field].split(' ').slice(1);
      const result = spawnSync(process.execPath, [fileURLToPath(new URL('../bin/hurry-up.mjs', import.meta.url)), ...passed], {
        encoding: 'utf8'
      });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout;
    };
    f.advance(2000);
    assert.match(await call('arm', '--cap', '3s'), /active · stop-and-report/);
    assert.match(await call('clock'), /active · stop-and-report/);
    f.advance(1100);
    assert.equal(await shell('hurry-up clock && echo work'), false);
    assert.match(await call('clock'), /triggered/);
    assert.match(await call('status', '--current'), /triggered/);
  });
