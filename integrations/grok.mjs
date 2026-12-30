import { STATUS_NAME, CONTROL_NAME, toolWork, safeError, collectingDriver } from './common.mjs';
import { check, hash } from '../src/value.mjs';
import { limited } from '../src/runtime.mjs';

// Unified driver for the Grok Build / Cursor product family's two hook dialects:
//
// 1. Grok Build Terminal CLI (checked 1.0.45 against its source; 1.0.44, 1.0.60 and 1.0.70 against the released binaries;
//    1.0.106 against upstream docs): PascalCase events under ~/.grok/hooks/*.json and <project>/.grok/hooks/*.json. Its stdin
//    envelope uses camelCase keys (hookEventName, sessionId, promptId on UserPromptSubmit/Stop/SubagentStop, toolName,
//    toolUseId, subagentType, subagentId) plus Claude's PascalCase hook_event_name.
//    - UserPromptSubmit: allowing stdout never reaches the model (systemMessage reaches the user); announcement rides the first
//      tool result.
//    - PreToolUse: deny with a 256-char reason; additionalContext reaches the model with the tool result.
//    - PostToolUse / PostToolUseFailure: additionalContext reaches the model with the result.
//    - Stop (end_turn): blocks voluntary exit via { decision: 'block', reason }; cancellation, failure and session ends settle.
//
// 2. Cursor Agents Window (docs.grok.com/build/agents-window/hooks): camelCase events under ~/.cursor/hooks.json and
//    <project>/.cursor/hooks.json (version 1). Its stdin envelope uses snake_case keys (hook_event_name, conversation_id,
//    generation_id, cursor_version, workspace_roots, tool_name, tool_input, tool_use_id, tool_output, error_message,
//    is_interrupt, subagent_id, parent_conversation_id, status).
//    - beforeSubmitPrompt: returns { continue: true } (or { continue: false, user_message } on failure).
//    - preToolUse / beforeShellExecution / beforeMCPExecution: policy-only (remind:false); returns { permission: 'allow' } or
//      { permission: 'deny', user_message, agent_message } (strict schema compliance required: malformed output fails closed).
//    - postToolUse / postToolUseFailure: runs afterTool (skipping is_interrupt failures) and delivers announcement + reminders
//      via { additional_context }.
//    - subagentStart: checks delegation policy, attaches subagent_id to parent_conversation_id, returns { permission }.
//    - stop: blocks voluntary early exits (status 'completed') via { followup_message } and records a one-shot marker so the
//      auto-submitted beforeSubmitPrompt continues the same root; aborted/error stops settle immediately.
//
// Neither surface exposes per-request token usage or an in-flight cancellation handle, so estimated-cost limits and kill mode
// are not offered (see contracts/grok.json and contracts/cursor.json).
const CURSOR_EVENTS = new Set([
  'sessionStart',
  'sessionEnd',
  'beforeSubmitPrompt',
  'preToolUse',
  'beforeShellExecution',
  'beforeMCPExecution',
  'postToolUse',
  'postToolUseFailure',
  'subagentStart',
  'subagentStop',
  'stop',
  'preCompact',
  'afterShellExecution',
  'afterMCPExecution',
  'afterFileEdit',
  'beforeReadFile',
  'afterAgentResponse',
  'afterAgentThought',
  'workspaceOpen'
]);
const CURSOR_NOOP = new Set([
  'sessionStart',
  'preCompact',
  'afterShellExecution',
  'afterMCPExecution',
  'afterFileEdit',
  'afterAgentResponse',
  'afterAgentThought',
  'workspaceOpen'
]);
const nonEmpty = value => (typeof value === 'string' && value ? value : null);
const statusTool = name => /(?:^|__|:)(hurryup_status|hurryup_clock)$/.exec(name ?? '')?.[1];
const controlTool = name => /(?:^|__|:)hurryup_control$/.test(name ?? '');
function parseArgs(value) {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}
function claimAnnouncement(c, binding) {
  if (!limited(c.runtime.receipt(binding.root))) return null;
  const key = { announced: hash([binding.root, binding.agent, binding.turn]) };
  if (c.bindings.read(key)) return null;
  c.bindings.transaction(key, () => ({ value: true, result: null }));
  return c.guidance(binding) || null;
}
export const grokEvent = input =>
  typeof input?.hook_event_name === 'string'
    ? input.hook_event_name
    : typeof input?.hookEventName === 'string'
      ? input.hookEventName
      : null;

async function handleCursor(c, input, name) {
  if (CURSOR_NOOP.has(name)) return {};
  if (name === 'beforeReadFile') return { permission: 'allow' };
  const session = nonEmpty(input.conversation_id ?? input.session_id ?? input.sessionId);
  check(session, 'hook', 'Invalid Cursor Agents Window hook input.');
  const followupKey = { followup: session };
  const clearFollowup = () => {
    if (c.bindings.read(followupKey)) c.bindings.transaction(followupKey, () => ({ value: null, result: null }));
  };

  if (name === 'sessionEnd') {
    const binding = c.lookup(session);
    clearFollowup();
    if (!binding) return {};
    const identity = hash([name, binding.turn, binding.agent]);
    if (!binding.parent) await c.endHelpers(binding, identity);
    if (c.openTurn(binding)) {
      const ended = c.finish(binding, identity);
      check(!ended.error, ended.error ?? 'finish', 'Hurry Up could not record the session end. Stop additional work and check status.');
    }
    return {};
  }
  if (name === 'beforeSubmitPrompt') {
    const turn = nonEmpty(input.generation_id ?? input.prompt_id ?? input.promptId);
    check(typeof input.prompt === 'string' && turn, 'identity', 'Cursor Agents Window did not provide a stable prompt identity.');
    c.noteHost(nonEmpty(input.cursor_version) ?? c.runningVersion());
    // When stop returns { followup_message }, Cursor auto-submits it as the next prompt with a new generation_id.
    // Match its exact hash once so the continuation keeps the same root and persistent clock.
    const pending = c.bindings.read(followupKey);
    if (pending) {
      clearFollowup();
      const current = c.lookup(session);
      if (
        (pending.hash === hash(input.prompt) ||
          pending.hash === hash(input.prompt.trim()) ||
          /^(?:HURRYUP|PERSIST):/.test(input.prompt.trimStart())) &&
        current &&
        !current.parent &&
        hash(current.root) === hash(pending.root) &&
        c.active(current)
      ) {
        c.continueRoot(session, turn, current, null, { capture: hash(input.prompt) });
        return { continue: true };
      }
    }
    const received = c.runtime.now();
    await c.supersede(session, turn, undefined, input.prompt);
    c.receive(session, turn, input.prompt, {
      received,
      cwd: input.cwd ?? input.workspace_roots?.[0] ?? input.workspaceRoot
    });
    return { continue: true };
  }
  if (name === 'subagentStart') {
    const childId = nonEmpty(input.subagent_id ?? input.subagentId);
    const parentId = nonEmpty(input.parent_conversation_id) ?? session;
    check(childId, 'identity', 'Cursor Agents Window did not name the helper it started.');
    const parent = c.require(parentId);
    const gate = await c.boundary(
      parent,
      {
        id: `subagentStart:${hash([parentId, childId, input.tool_call_id ?? input.generation_id ?? ''])}`,
        work: 'delegate',
        billable: true,
        remind: false
      },
      collectingDriver([], () => parent)
    );
    if (!gate.allow) return { permission: 'deny', user_message: c.refusal(parent, gate) };
    const known = c.lookup(childId);
    if (!known) c.attach(parent, childId, 'attached');
    else c.revive(known, ['subagentStart', input.generation_id ?? parentId]);
    return { permission: 'allow' };
  }
  if (name === 'subagentStop') {
    const binding = c.lookup(nonEmpty(input.subagent_id ?? input.subagentId) ?? session);
    if (!binding?.parent) return {};
    if (c.tracking(binding)) c.finish(binding, hash([name, input.generation_id ?? '', binding.agent]));
    return {};
  }
  if (name === 'stop') {
    const turn = nonEmpty(input.generation_id ?? input.prompt_id ?? input.promptId) ?? undefined;
    const binding = c.lookup(session, turn);
    if (!binding || binding.parent) return {};
    const current = c.lookup(session);
    if (current && current.turn !== binding.turn && hash(current.root) === hash(binding.root)) return {};
    const voluntary = input.status === undefined || input.status === 'completed';
    if (voluntary) {
      const attempt = await c.stopAttempt(binding);
      if (!attempt.allowStop) {
        c.bindings.transaction(followupKey, () => ({
          value: { hash: hash(attempt.message), root: binding.root },
          result: null
        }));
        return { followup_message: attempt.message };
      }
    }
    const identity = hash([name, turn ?? binding.turn, session]);
    await c.endHelpers(binding, identity);
    if (c.openTurn(binding)) c.finish(binding, identity);
    clearFollowup();
    return {};
  }

  check(
    ['preToolUse', 'beforeShellExecution', 'beforeMCPExecution', 'postToolUse', 'postToolUseFailure'].includes(name),
    'hook',
    'This event has no installed hook handler.'
  );
  const participant = nonEmpty(input.subagent_id ?? input.subagentId) ?? session;
  const binding = c.require(participant);
  const isShell = name === 'beforeShellExecution';
  const toolName = isShell ? 'Shell' : nonEmpty(input.tool_name ?? input.toolName);
  check(toolName, 'identity', 'Cursor Agents Window did not name this tool.');
  const toolInput = isShell
    ? { command: input.command ?? '', ...(input.cwd ? { cwd: input.cwd } : {}) }
    : parseArgs(input.tool_input ?? input.toolInput);

  const status = statusTool(toolName);
  if (status || controlTool(toolName)) {
    if (name !== 'preToolUse' && name !== 'beforeMCPExecution') return {};
    const text = controlTool(toolName) ? c.inactiveTool(binding, CONTROL_NAME) : c.status(binding, undefined, status);
    return { permission: 'deny', user_message: text, agent_message: text };
  }

  const callId = nonEmpty(input.tool_use_id ?? input.toolUseId ?? input.tool_call_id);
  const isPre = name === 'preToolUse' || name === 'beforeShellExecution' || name === 'beforeMCPExecution';
  if (!callId && name !== 'beforeShellExecution' && name !== 'beforeMCPExecution')
    check(false, 'identity', 'This tool boundary has no stable tool-call identity.');
  const id = callId ? `${name}:${callId}` : `${name}:${c.sequence(['tool', participant, name])}:${hash([toolName, toolInput ?? null])}`;

  if (isPre) {
    // A late tool hook must not report another generation's setup error. Helpers still use their attached binding.
    const turn = nonEmpty(input.generation_id);
    if (await c.command(binding, toolName, toolInput, { cwd: input.cwd ?? input.workspace_roots?.[0], turn }))
      return { permission: 'allow' };
    // Policy only: permission hooks deliver agent_message only on deny, so reminders wait for postToolUse/postToolUseFailure.
    const result = await c.boundary(
      binding,
      { id, ...toolWork('cursor', toolName, toolInput), billable: true, remind: false },
      collectingDriver([], () => binding)
    );
    if (!result.allow) {
      const reason = c.refusal(binding, result);
      return { permission: 'deny', user_message: reason, agent_message: reason };
    }
    return { permission: 'allow' };
  }

  const texts = [];
  const driver = collectingDriver(texts, () => binding);
  const interrupted = name === 'postToolUseFailure' && (input.is_interrupt === true || input.isInterrupt === true);
  const rawResult = input.error_message
    ? { error: input.error_message }
    : input.error
      ? { error: input.error }
      : (input.tool_output ?? input.toolResult ?? input.tool_response);
  const failed = name === 'postToolUseFailure' || input.is_error === true || input.isError === true;

  if (interrupted) await c.boundary(binding, { id, work: 'tick', billable: true }, driver);
  else await c.afterTool(binding, { id, work: 'tick', billable: true }, driver, toolName, rawResult, failed, toolInput);

  const text = [claimAnnouncement(c, binding), ...texts].filter(Boolean).join('\n');
  return text ? { additional_context: text } : {};
}

export async function handle(c, input) {
  const name = grokEvent(input);
  if (name && CURSOR_EVENTS.has(name)) return handleCursor(c, input, name);
  const session = input?.sessionId,
    helper = typeof input?.subagentType === 'string';
  check(name && typeof session === 'string' && session, 'hook', 'Invalid Grok Build hook input.');
  if (name === 'SessionStart' || name === 'PreCompact' || name === 'PostCompact' || name === 'Notification') return {};
  if (name === 'SessionEnd') {
    const binding = c.lookup(session);
    if (!binding) return {};
    const identity = hash([name, binding.turn, binding.agent]);
    // A root session's end ends the helpers it still ran (they run inside the same Grok process).
    if (!binding.parent) await c.endHelpers(binding, identity);
    if (c.openTurn(binding)) {
      const ended = c.finish(binding, identity);
      check(!ended.error, ended.error ?? 'finish', 'Hurry Up could not record the session end. Stop additional work and check status.');
    }
    return {};
  }
  if (name === 'UserPromptSubmit') {
    check(
      typeof input.prompt === 'string' && typeof input.promptId === 'string' && input.promptId,
      'identity',
      'Grok Build did not provide a stable prompt identity.'
    );
    // A helper's own prompt (observe-only in Grok) continues the helper SubagentStart attached; it is never a new root.
    if (helper && !c.lookup(session)) return {};
    // A turn Grok starts on its own when background work finishes (promptId task-completed-<id>, bash-, monitor-, subagent-,
    // workflow-completed-) continues the latest request under the same limit. Any other new prompt ends the session's earlier
    // turn if it is still open: typing while Grok works cancels that turn and sends the new prompt, with no Stop for it.
    const auto = !helper && /^(?:task|bash|monitor|subagent|workflow)-completed-/.test(input.promptId);
    const received = c.runtime.now();
    if (!helper && !auto) await c.supersede(session, input.promptId, undefined, input.prompt);
    const binding =
      (auto && c.continueRoot(session, input.promptId)) ||
      c.receive(session, input.promptId, input.prompt, { received, userInput: !auto && !helper, cwd: input.workspaceRoot ?? input.cwd });
    if (binding.parent) return {};
    // Shown to the user as a hook note; the model gets it with the first tool result.
    const guidance = c.guidance(binding);
    return guidance ? { systemMessage: guidance } : {};
  }
  if (name === 'SubagentStart') {
    check(typeof input.subagentId === 'string' && input.subagentId, 'identity', 'Grok Build did not name the helper it started.');
    // The helper shares its parent's request (with or without a limit); its own events then find it by its session id.
    // A helper started again (resumed with more work) continues under its shared limit (Controller.revive).
    const known = c.lookup(input.subagentId);
    if (!known) c.attach(c.require(session), input.subagentId, 'attached');
    else c.revive(known, ['SubagentStart', input.promptId ?? session]);
    return {};
  }
  if (name === 'SubagentStop') {
    const binding = c.lookup(input.subagentId ?? session);
    if (!binding?.parent) return {};
    if (c.tracking(binding)) c.finish(binding, hash([name, input.promptId ?? '', binding.agent]));
    return {};
  }
  if (name === 'Stop' || name === 'StopFailure' || name === 'StopCancelled') {
    // Grok also fires an observe-only Stop (reason 'shutdown') when the session ends; SessionEnd settles that case.
    if (name === 'Stop' && input.reason !== 'end_turn') return {};
    // The turn that ended, by its prompt identity: a Stop for an earlier prompt that arrives after the user's next prompt
    // finishes that earlier turn, never the current one (which would otherwise stay active and deny every later tool).
    const turn = typeof input.promptId === 'string' && input.promptId ? input.promptId : undefined;
    const binding = c.lookup(session, turn);
    if (!binding || binding.parent) return {};
    // Nor does it end the turn Grok has since continued the same request in (background work finished).
    const current = c.lookup(session);
    if (current && current.turn !== binding.turn && hash(current.root) === hash(binding.root)) return {};
    if (name === 'Stop') {
      const block = await c.stopBlock(binding);
      if (block) return block;
    }
    const question = name === 'Stop' && c.question(binding),
      summary = question ? null : c.runtime.summary(binding.root, 'best available result');
    if (c.openTurn(binding)) c.finish(binding, hash([name, input.promptId ?? binding.turn, session]));
    return question ? { systemMessage: `HURRYUP: Waiting for the user's answer: ${question}` } : summary ? { systemMessage: summary } : {};
  }
  check(['PreToolUse', 'PostToolUse', 'PostToolUseFailure'].includes(name), 'hook', 'This event has no installed hook handler.');
  check(typeof input.toolUseId === 'string' && input.toolUseId, 'identity', 'This tool boundary has no stable tool-call identity.');
  const binding = c.require(session);
  const texts = [];
  const driver = collectingDriver(texts, () => binding);
  const status = statusTool(input.toolName);
  if (status || controlTool(input.toolName)) {
    if (name !== 'PreToolUse') return {};
    // The MCP tool list is static. Every call is answered here, as the denial text the model reads: the deprecated control
    // tool changes nothing, status reports the current limit (or that none is active). The MCP server never runs.
    const text = controlTool(input.toolName) ? c.inactiveTool(binding, CONTROL_NAME) : c.status(binding, undefined, status);
    return { hookSpecificOutput: { hookEventName: name, permissionDecision: 'deny', permissionDecisionReason: text } };
  }
  if (
    name === 'PreToolUse' &&
    (await c.command(binding, input.toolName, input.toolInputTruncated ? null : input.toolInput, { cwd: input.cwd ?? input.workspaceRoot }))
  )
    return {};
  const id = `${name}:${input.toolUseId}`;
  const result =
    name === 'PreToolUse'
      ? await c.boundary(
          binding,
          { id, ...toolWork('grok', input.toolName, input.toolInputTruncated ? null : input.toolInput), billable: true },
          driver
        )
      : await c.afterTool(
          binding,
          { id, work: 'tick', billable: true },
          driver,
          input.toolName,
          input.error ? { error: input.error } : (input.toolResult ?? input.tool_response),
          name === 'PostToolUseFailure' || input.isError === true,
          input.toolInput
        );
  // A denial reason is clipped by Grok at 256 characters (contracts/grok.json reminderChars) and drops additionalContext: it
  // carries this boundary's reminder or, when none was due, the refusal's own reason (a refused delegation, a finished
  // participant, the reached limit), fitted whole to that channel.
  if (name === 'PreToolUse' && !result.allow)
    return {
      hookSpecificOutput: {
        hookEventName: name,
        permissionDecision: 'deny',
        permissionDecisionReason: c.refusal(
          binding,
          texts.length ? { ...result, messages: texts.map(text => ({ text })) } : result,
          undefined,
          { maxChars: c.install.capabilities?.reminderChars }
        )
      }
    };
  const text = [claimAnnouncement(c, binding), ...texts].filter(Boolean).join('\n');
  return text ? { hookSpecificOutput: { hookEventName: name, additionalContext: text } } : {};
}
export function hookFailure(input, error) {
  const text = `HURRYUP: ${safeError(error)}`,
    name = grokEvent(input);
  if (name === 'PreToolUse')
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: text } };
  if (name === 'UserPromptSubmit') return { decision: 'block', reason: text };
  if (name === 'preToolUse' || name === 'beforeShellExecution' || name === 'beforeMCPExecution')
    return { permission: 'deny', user_message: text, agent_message: text };
  if (name === 'subagentStart') return { permission: 'deny', user_message: text };
  if (name === 'beforeSubmitPrompt') return { continue: false, user_message: text };
  return {};
}
export { STATUS_NAME };
