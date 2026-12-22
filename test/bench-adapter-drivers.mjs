import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Controller } from '../integrations/common.mjs';
import { hook } from '../integrations/hooks.mjs';
import { createPlugin, setupPlugin } from '../integrations/opencode.mjs';
import { handle as handleGrok } from '../integrations/grok.mjs';
import { handle as handleAntigravity } from '../integrations/antigravity.mjs';
import { handle as handleCopilot } from '../integrations/copilot.mjs';
import { contract } from '../integrations/registry.mjs';
import { capturePi, fakeTool } from './product-harness.mjs';

const PROMPT = 'HURRY UP 1m\nFix the parser.';
// One driver per host: capture the prompt through the adapter's own callbacks, then offer a tool call by its native name.
export const DRIVERS = {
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
  async opencode2(t, f) {
    const hooks = {};
    const register = async (name, fn) => {
      hooks[name] = fn;
    };
    const cleanup = await setupPlugin(
      {
        session: { hook: register, get: async ({ sessionID }) => ({ id: sessionID }) },
        tool: { hook: register, transform: async () => {} },
        event: { subscribe: () => [] }
      },
      f.config,
      f.options
    );
    t.after(cleanup);
    await hooks.prompt({ sessionID: 'root', messageID: 'turn', prompt: { text: f.prompt ?? PROMPT } });
    return async (id, tool, input = {}) => {
      try {
        await hooks['execute.before']({ id, sessionID: 'root', messageID: 'assistant', tool, input });
        return true;
      } catch (error) {
        if (!/HURRY.?UP/i.test(error.message)) throw error;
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
        cursor_version: f.config.hostVersion ?? contract('cursor').versions[0],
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
