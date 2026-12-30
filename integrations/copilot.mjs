import { STATUS_NAME, CONTROL_NAME, toolWork, safeError, collectingDriver } from './common.mjs';
import { check, hash } from '../src/value.mjs';
import { limited } from '../src/runtime.mjs';

// GitHub Copilot CLI command hooks (~/.copilot/hooks/hurry-up.json and <project>/.github/hooks/hurry-up.json, version 1).
// Accepts both native camelCase payloads (sessionId, toolName, toolArgs, toolResult, agentId, parentAgentId) and VS Code
// compatible PascalCase/snake_case payloads (hook_event_name, session_id, tool_name, tool_input, tool_result, agent_id,
// parent_agent_id). Because camelCase payloads omit hookEventName, entry.mjs supplies it from argv[3] when absent.
//
// What Copilot CLI lets a command hook do, and so what Hurry Up does there:
// - userPromptSubmitted: command-hook stdout is dropped; prompt is captured here and announced on the first postToolUse /
//   postToolUseFailure (or subagentStart for helpers).
// - preToolUse: policy-only (remind:false); deny with permissionDecision/permissionDecisionReason, allow with {} so normal
//   user permission prompts remain intact. Local hurryup_clock/hurryup_status calls are answered directly via denial text.
// - postToolUse / postToolUseFailure: afterTool updates the stuck-loop guard with parsed toolArgs and delivers announcement
//   and due reminders via additionalContext.
// - agentStop / stop: blocks voluntary early exits (Persistent floor) via { decision: 'block', reason }; otherwise settles.
// - No per-request token usage or in-flight cancellation handle is exposed, so estimated-cost limits and kill mode are not
//   offered (see contracts/copilot.json).
const EVENTS = Object.freeze({
  sessionStart: 'sessionStart',
  SessionStart: 'sessionStart',
  sessionEnd: 'sessionEnd',
  SessionEnd: 'sessionEnd',
  userPromptSubmitted: 'userPromptSubmitted',
  UserPromptSubmit: 'userPromptSubmitted',
  preToolUse: 'preToolUse',
  PreToolUse: 'preToolUse',
  postToolUse: 'postToolUse',
  PostToolUse: 'postToolUse',
  postToolUseFailure: 'postToolUseFailure',
  PostToolUseFailure: 'postToolUseFailure',
  subagentStart: 'subagentStart',
  SubagentStart: 'subagentStart',
  subagentStop: 'subagentStop',
  SubagentStop: 'subagentStop',
  agentStop: 'agentStop',
  stop: 'agentStop',
  Stop: 'agentStop',
  preCompact: 'preCompact',
  PreCompact: 'preCompact',
  errorOccurred: 'errorOccurred',
  ErrorOccurred: 'errorOccurred',
  notification: 'notification',
  Notification: 'notification'
});
const nonEmpty = value => (typeof value === 'string' && value ? value : null);
const statusTool = name => /(?:^|__|-)(hurryup_status|hurryup_clock)$/.exec(name ?? '')?.[1];
const controlTool = name => /(?:^|__|-)hurryup_control$/.test(name ?? '');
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
export const copilotEvent = input => EVENTS[input?.hookEventName ?? input?.hook_event_name] ?? null;

export async function handle(c, input) {
  const name = copilotEvent(input),
    session = nonEmpty(input?.sessionId ?? input?.session_id);
  check(name && session, 'hook', 'Invalid Copilot CLI hook input.');
  if (['sessionStart', 'preCompact', 'errorOccurred', 'notification'].includes(name)) return {};
  const agentId = nonEmpty(input.agentId ?? input.agent_id ?? input.subagentId ?? input.subagent_id);
  const parentAgentId = nonEmpty(input.parentAgentId ?? input.parent_agent_id);

  if (agentId && agentId !== session) {
    const known = c.lookup(agentId);
    const parent = c.lookup(parentAgentId ?? session);
    const root = c.lookup(session);
    if (
      (known && (!parent || known.parent !== parent.agent || known.runId !== parent.runId)) ||
      (parent && root && parent.runId !== root.runId)
    ) {
      return name === 'preToolUse'
        ? { permissionDecision: 'deny', permissionDecisionReason: 'HURRYUP: This helper belongs to another request.' }
        : {};
    }
  }
  if (name === 'sessionEnd') {
    const binding = c.lookup(agentId ?? session);
    if (!binding) return {};
    const identity = hash([name, binding.turn, binding.agent]);
    if (!binding.parent) await c.endHelpers(binding, identity);
    if (c.openTurn(binding)) {
      const ended = c.finish(binding, identity);
      check(!ended.error, ended.error ?? 'finish', 'Hurry Up could not record the session end. Stop additional work and check status.');
    }
    return {};
  }
  if (name === 'userPromptSubmitted') {
    check(typeof input.prompt === 'string', 'identity', 'Copilot CLI did not provide a prompt.');
    // A subagent prompt is never a new independent root.
    if (agentId && agentId !== session) return {};
    const received = c.runtime.now();
    c.noteHost(c.runningVersion());
    const promptId = nonEmpty(input.promptId ?? input.prompt_id ?? input.turnId ?? input.turn_id);
    const turn =
      promptId ??
      (input.timestamp !== undefined && input.timestamp !== null
        ? `prompt:${hash([session, String(input.timestamp), input.prompt])}`
        : `prompt:${c.sequence(['prompt', session])}`);
    await c.supersede(session, turn, undefined, input.prompt);
    c.receive(session, turn, input.prompt, { received, cwd: input.cwd });
    return {};
  }
  if (name === 'subagentStart') {
    const parentKey = parentAgentId ?? session;
    const parent = c.lookup(parentKey);
    if (!parent) return {};
    if (agentId && agentId !== parentKey) {
      if (!c.active(parent) && limited(c.runtime.receipt(parent.root))) return {};
      const known = c.lookup(agentId);
      // A reused agent id alone no longer identifies a particular execution.
      // Publish the host's start time with the new epoch in the same binding.
      const start = Number.isSafeInteger(input.timestamp) ? input.timestamp : null;
      const child = known
        ? c.revive({ ...known, copilotStart: { epoch: known.epoch + 1, at: start } }, ['subagentStart', agentId]) || known
        : c.attach(parent, agentId, 'attached');
      const guidance = claimAnnouncement(c, child);
      return guidance ? { additionalContext: guidance } : {};
    }
    // Copilot CLI's documented subagentStart payload may omit agentId; still prepend helper guidance when limited.
    if (!limited(c.runtime.receipt(parent.root))) return {};
    const guidance = c.guidance({ ...parent, parent: parent.agent });
    return guidance ? { additionalContext: guidance } : {};
  }
  if (name === 'subagentStop') {
    const binding = c.lookup(agentId ?? session);
    if (!binding?.parent) return {};
    if (binding.epoch > 0) {
      const start = binding.copilotStart;
      // Ambiguous stops wait for root agentStop/sessionEnd. A delayed stop
      // from a prior execution cannot identify itself by the current epoch.
      if (start?.epoch !== binding.epoch || start.at == null || !Number.isSafeInteger(input.timestamp) || input.timestamp <= start.at)
        return {};
    }
    if (c.tracking(binding)) c.finish(binding, hash([name, binding.turn, binding.agent]));
    return {};
  }
  if (name === 'agentStop') {
    const turn = nonEmpty(input.promptId ?? input.prompt_id ?? input.turnId ?? input.turn_id) ?? undefined;
    const binding = c.lookup(session, turn);
    if (!binding || binding.parent) return {};
    const current = c.lookup(session);
    if (current && current.turn !== binding.turn && hash(current.root) === hash(binding.root)) return {};
    const stopReason = nonEmpty(input.stopReason ?? input.stop_reason);
    if (!stopReason || stopReason === 'end_turn') {
      const block = await c.stopBlock(binding);
      if (block) return block;
    }
    const identity = hash([name, turn ?? binding.turn, session]);
    await c.endHelpers(binding, identity);
    if (c.openTurn(binding)) c.finish(binding, identity);
    return {};
  }

  check(['preToolUse', 'postToolUse', 'postToolUseFailure'].includes(name), 'hook', 'This event has no installed hook handler.');
  const toolName = nonEmpty(input.toolName ?? input.tool_name);
  check(toolName, 'identity', 'Copilot CLI did not name this tool.');
  const toolArgs = parseArgs(input.toolArgs ?? input.tool_input);
  const participant = agentId ?? session;
  let binding = c.lookup(participant);
  if (!binding && agentId) {
    // Subagents whose subagentStart omitted agentId (or general-purpose agents that skip subagentStart) attach on first tool
    // hook if their parent binding is live or unlimited; unattached subagents fail closed via c.require below.
    const parentKey = parentAgentId ?? (session !== agentId ? session : null);
    const parent = parentKey ? c.lookup(parentKey) : null;
    if (parent && (c.active(parent) || !limited(c.runtime.receipt(parent.root)))) binding = c.attach(parent, agentId, 'attached');
  }
  binding ??= c.require(participant);

  const status = statusTool(toolName);
  if (status || controlTool(toolName)) {
    if (name !== 'preToolUse') return {};
    const text = controlTool(toolName) ? c.inactiveTool(binding, CONTROL_NAME) : c.status(binding, undefined, status);
    return { permissionDecision: 'deny', permissionDecisionReason: text };
  }

  const callId = nonEmpty(input.toolUseId ?? input.tool_use_id ?? input.toolCallId ?? input.tool_call_id);
  const id = callId
    ? `${name}:${callId}`
    : `${name}:${c.sequence(['tool', participant, name])}:${hash([toolName, toolArgs ?? null, input.timestamp ?? null])}`;

  if (name === 'preToolUse') {
    if (await c.command(binding, toolName, toolArgs, { cwd: input.cwd })) return {};
    // Policy only: Copilot CLI's preToolUse has no additionalContext field on allow, so reminders stay queued for postToolUse.
    const result = await c.boundary(
      binding,
      { id, ...toolWork('copilot', toolName, toolArgs), billable: true, remind: false },
      collectingDriver([], () => binding)
    );
    return result.allow ? {} : { permissionDecision: 'deny', permissionDecisionReason: c.refusal(binding, result) };
  }

  const texts = [];
  const driver = collectingDriver(texts, () => binding);
  const interrupted = name === 'postToolUseFailure' && (input.isInterrupt === true || input.is_interrupt === true);
  const raw = input.error ? { error: input.error } : (input.toolResult ?? input.tool_result ?? input.result ?? input.tool_response);
  const textResult = raw?.textResultForLlm ?? raw?.text_result_for_llm;
  const resultType = raw?.resultType ?? raw?.result_type;
  const normalized = textResult !== undefined && raw && typeof raw === 'object' ? { ...raw, output: raw.output ?? textResult } : raw;
  const failed =
    name === 'postToolUseFailure' ||
    input.isError === true ||
    input.is_error === true ||
    resultType === 'failure' ||
    resultType === 'error';
  const blocked = resultType === 'denied' || resultType === 'rejected';

  if (interrupted || blocked) await c.boundary(binding, { id, work: 'tick', billable: true }, driver);
  else await c.afterTool(binding, { id, work: 'tick', billable: true }, driver, toolName, normalized, failed, toolArgs);

  const text = [claimAnnouncement(c, binding), ...texts].filter(Boolean).join('\n');
  return text ? { additionalContext: text } : {};
}

export function hookFailure(input, error) {
  const text = `HURRYUP: ${safeError(error)}`,
    name = copilotEvent(input);
  if (name === 'preToolUse') return { permissionDecision: 'deny', permissionDecisionReason: text };
  return {};
}
export { STATUS_NAME };
