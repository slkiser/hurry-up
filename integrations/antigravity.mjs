import { readFileSync } from 'node:fs';
import { CLOCK_NAME, STATUS_NAME, CONTROL_NAME, toolWork, safeError, collectingDriver } from './common.mjs';
import { acpVariants, t3Turn, t3Reconcile, t3Joined, t3Work, t3Sending, t3Delegating, T3_KEPT } from './t3.mjs';
import { check, hash } from '../src/value.mjs';
import { recoveryIssue } from '../src/runtime.mjs';
import { closedText } from '../src/semantic.mjs';

// Antigravity CLI (agy; checked 1.2.16, 1.3.6, 1.4.7 and 1.5.0, closed source, checked against the released binaries confined to a local
// fake model) command hooks from ~/.gemini/config/hooks.json or a workspace's .agents/hooks.json. camelCase envelope:
// conversationId, workspacePaths, transcriptPath (the conversation's transcript_full.jsonl), artifactDirectoryPath, modelName.
//
// What agy lets a hook do, and so what Hurry Up does there:
// - No hook sees the user's prompt. PreInvocation runs before every model call (invocationNum restarts at 0 for each new
//   input); at invocation 0 the transcript's newest USER_EXPLICIT USER_INPUT step holds the request, and its step_index is the
//   turn's identity. A parent woken by its helper's result starts again at invocation 0 with the same user input: the same turn.
// - PreInvocation injectSteps ephemeralMessage reaches only that model call. Each participant gets the announcement
//   on its first attached call, then compact status on later calls, along with any due reminders.
// - PreToolUse { decision: "deny", reason } refuses a tool; the model reads "tool call denied by pre-tool hook: <reason>".
//   Older releases deny on {} or hook errors. 1.5.25 and 1.5.30 fail open on either, so refusals always carry
//   an explicit decision and allowed calls produce no output (entry.mjs). There is no tool
//   call identity: conversationId + stepIdx is used.
// - Helpers (invoke_subagent) run as their own conversations with no parent id in the hook input; the helper's transcript
//   starts with a SYSTEM_MESSAGE whose sender is the parent's conversation id. The transcript is written after the helper's
//   first model call, so a helper is attached at its first tool call or second model call. Nothing is injected before then:
//   an injected step would come first in its transcript.
// - Stop ends a turn (fullyIdle: false while a helper still runs, and the parent is woken again later). A turn that never gets
//   its fully idle Stop ends with the conversation's next request; the hook's parent is the agy process, recorded so that
//   once agy exits the turn no longer blocks uninstall or update.
// There is no per-request usage a hook can read with the model that served it, and no acknowledged cancellation handle for in-flight requests and their descendants, so
// estimated-cost limits and kill mode are not offered (see contracts/antigravity.json). PostToolUse is not used: a failing
// PostToolUse hook replaces the tool's output (before 1.4.3).
const statusTool = name => /(?:^|[_.])(hurryup_status|hurryup_clock)$/.exec(name ?? '')?.[1];
const controlTool = name => /(?:^|[_.])hurryup_control$/.test(name ?? '');
// agy loads MCP tools lazily: the model calls call_mcp_tool { ServerName, ToolName, Arguments }. An eagerly loaded one is
// named mcp_<server>_<tool>.
function toolCall(call) {
  if (call?.name !== 'call_mcp_tool') return { tool: call?.name, toolArgs: call?.args };
  const { ServerName, ToolName, Arguments } = call.args ?? {};
  return { tool: `${String(ServerName ?? '')}.${typeof ToolName === 'string' ? ToolName : ''}`, toolArgs: Arguments };
}
const PARENT = /^The following is a <SYSTEM_MESSAGE>[\s\S]*?\bsender=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/;
// Up to the last closing tag: a prompt may itself contain the tag (pasted text).
const REQUEST = /^<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>(?![\s\S]*<\/USER_REQUEST>)/;

// A helper's transcript does not exist yet at its first model call: no rows.
export function transcriptRows(path) {
  check(typeof path === 'string' && path, 'identity', 'Antigravity did not name its conversation transcript.');
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      /* A partly written last line. */
    }
  }
  return rows;
}
// A model response can be in flight when the user types. Its presence alone cannot tell us who sent the input.
export function latestRequest(rows) {
  let answered = false;
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    if (r?.source === 'MODEL') answered = true;
    if (r?.source !== 'USER_EXPLICIT' || r.type !== 'USER_INPUT' || typeof r.content !== 'string' || !Number.isSafeInteger(r.step_index))
      continue;
    const m = REQUEST.exec(r.content);
    return { turn: String(r.step_index), prompt: m ? m[1] : r.content, answered };
  }
  return null;
}
// The parent conversation that started this helper, read from the helper's first transcript step.
export function helperParent(rows) {
  const first = rows.find(r => Number.isSafeInteger(r?.step_index)) ?? null;
  if (first?.step_index !== 0 || first.source !== 'SYSTEM' || first.type !== 'SYSTEM_MESSAGE' || typeof first.content !== 'string')
    return null;
  return PARENT.exec(first.content)?.[1] ?? null;
}

// The Antigravity IDE and Antigravity 2.0 read the same hooks.json files; their conversations live in their own app folder
// (~/.gemini/antigravity-ide, ~/.gemini/antigravity) and are not this CLI's: nothing is recorded or answered for them.
const APP = /[\\/]\.gemini[\\/]([^\\/]+)[\\/]brain[\\/]/;
export const otherApp = input =>
  [input.artifactDirectoryPath, input.transcriptPath].some(
    p => typeof p === 'string' && APP.test(p) && !['antigravity-cli', 'antigravity-acp'].includes(APP.exec(p)[1])
  );

function participant(c, input, rows = null) {
  const conversation = input.conversationId,
    known = c.lookup(conversation);
  if (known) {
    // A finished helper given more work wakes in the same conversation: it shares the limit again while its parent works.
    if (known.parent && !c.active(known)) c.revive(known, ['woken', conversation, String(input.invocationNum ?? input.stepIdx ?? '')]);
    return known;
  }
  // A helper's first hook event: attach it to its parent's request while the parent is still working on it.
  const parentId = helperParent(rows ?? transcriptRows(input.transcriptPath));
  const parent = parentId ? c.lookup(parentId) : null;
  return parent && c.tracking(parent) ? c.attach(parent, conversation, 'attached') : null;
}

const terminate = reason => ({ terminationBehavior: 'terminate', injectSteps: [{ ephemeralMessage: 'HURRYUP: ' + reason }] });
export async function handle(c, input) {
  const name = input.hook_event_name,
    conversation = input.conversationId;
  let cwd = input.workspacePaths?.[0] ?? input.cwd;
  if (otherApp(input ?? {})) return {};
  check(typeof name === 'string' && typeof conversation === 'string' && conversation, 'hook', 'Invalid Antigravity hook input.');
  if (name === 'PreInvocation') {
    check(Number.isSafeInteger(input.invocationNum), 'identity', 'Antigravity did not number this model call.');
    let binding = c.lookup(conversation),
      kept = false;
    if (binding?.parent) {
      if (binding.t3 && input.invocationNum === 0) {
        const request = latestRequest(transcriptRows(input.transcriptPath));
        if (request && request.turn !== binding.turn) {
          const event = { session_id: conversation, cwd, workspacePaths: input.workspacePaths, prompt: request.prompt };
          const follow = await t3Turn(c, event, conversation);
          if (follow?.kind !== 'helper') return terminate(follow?.block ?? 'Cannot verify the parent. Restart this helper.');
          binding = c.attach(follow.parent, conversation, request.turn, { t3: follow.t3 });
        }
      }
      binding = participant(c, input);
    } else if (input.invocationNum === 0) {
      // A helper is never its own request: its parent is read first.
      const rows = transcriptRows(input.transcriptPath),
        request = helperParent(rows) ? null : latestRequest(rows);
      // Never replay a bound prompt. Check unseen input even after a model response, but don't wait for
      // a background run that T3 may not have recorded yet.
      const unseen = request && request.turn !== binding?.turn,
        queued = Boolean(unseen && binding && request.answered),
        received = unseen && c.runtime.now(),
        event = { session_id: conversation, cwd, workspacePaths: input.workspacePaths };
      if (unseen) event.prompt = request.prompt;
      const t3 = unseen ? await t3Turn(c, event, conversation, { wake: queued }) : null;
      if (t3?.block) return terminate(t3.block);
      cwd = event.cwd;
      if (binding && !unseen) {
        const wake = binding.t3?.request && (await t3Turn(c, event, conversation, { wake: true }));
        if (wake?.block) return terminate(wake.block);
        const run = wake?.kind === 'continue' && wake.from && hash(wake.from) === hash(binding) ? wake.t3 : null;
        binding = c.continueRoot(conversation, binding.turn, binding, run) ?? binding;
      } else if (
        queued &&
        (t3?.issue || (t3?.kind === 'continue' && (t3.from === undefined || (t3.from && hash(t3.from.root) === hash(binding.root)))))
      ) {
        // Keep background completions on the bound turn. continueRoot checks that the T3 request is unchanged.
        const run = t3.kind === 'continue' ? t3.t3 : null;
        binding = c.continueRoot(conversation, binding.turn, binding, run) ?? binding;
      } else if (!request) binding = participant(c, input, rows);
      else {
        const { turn, prompt } = request;
        kept = Boolean(t3?.issue && c.limiting(conversation));
        const asked = t3?.kind === 'agent' && (t3.from || (binding && c.question(binding)));
        const from = t3?.from,
          reply = t3?.reply ? `t3:${t3.reply}` : undefined;
        if (from && binding && hash(binding.root) !== hash(from.root)) await c.supersede(conversation, turn);
        binding = null;
        if (kept || asked || t3?.kind === 'continue') binding = c.continueRoot(conversation, turn, from, t3.t3, { kept });
        else if (t3?.kind === 'helper') {
          binding = c.attach(t3.parent, conversation, turn, { t3: t3.t3 });
          if (t3.t3.thread) t3Joined(c, event, binding, t3.task);
        } else await c.supersede(conversation, turn, reply, t3 ? t3.text : prompt);
        binding ??= t3
          ? c.receive(conversation, turn, t3.text ?? (t3.issue ? (acpVariants(prompt.replaceAll('\r\n', '\n')).at(-1) ?? prompt) : ''), {
              received,
              cwd,
              userInput: t3.kind === 'user' || Boolean(t3.issue),
              relayOnly: t3.relayOnly,
              steer: true,
              issue: t3.issue,
              t3: t3.t3,
              reply,
              from
            })
          : c.receive(conversation, turn, prompt, { received, cwd });
      }
      if (t3?.relay) await c.armRelay(binding, t3);
    }
    binding ??= participant(c, input);
    if (!binding) return {};
    const receipt = c.runtimeFor(binding).receipt(binding.root);
    if (receipt.closed?.reason === 'clarification-cap') {
      // A terminated invocation has no model to relay the ephemeral guidance to the user.
      const text = closedText(receipt, c.install.capabilities);
      return { terminationBehavior: 'terminate', injectSteps: [{ ephemeralMessage: text }, { errorMessage: { userMessage: text } }] };
    }
    if (!receipt.state?.people[binding.agent]?.active) {
      const issue = recoveryIssue(receipt);
      if (issue) return terminate(issue);
      if (binding.parent && binding.t3 && c.runtimeFor(binding).read(binding.root)?.triggered) return { terminationBehavior: 'terminate' };
      if (input.invocationNum === 0 && !binding.parent) {
        const message = c.guidance(binding);
        if (message) return { injectSteps: [{ ephemeralMessage: message }] };
      }
      return {};
    }
    t3Reconcile(c, binding);
    // The first invocation after a fully idle Stop can repeat both counters before the wake is written.
    const texts = [],
      invocation = [conversation, binding.turn, input.initialNumSteps, input.invocationNum],
      epoch = c.runtimeFor(binding).read(binding.root).people[binding.agent].epoch;
    if (epoch) invocation.push(epoch);
    const result = await c.boundary(
      binding,
      { id: `invocation:${hash(invocation)}`, work: 'model', billable: true },
      collectingDriver(texts, () => binding)
    );
    // A helper can attach after invocation 0, and a wake can reset the counter in the same turn.
    const key = { announced: hash([binding.root, binding.agent, binding.turn, epoch ?? 0]) };
    const first = !c.bindings.read(key) && c.bindings.transaction(key, previous => ({ value: true, result: !previous }));
    const guidance = first
      ? c.guidance(binding)
      : c.status(binding, undefined, CLOCK_NAME).replace(/^HURRYUP: active /, 'HURRYUP: Active limit ');
    const text = [kept ? T3_KEPT : null, guidance, ...texts, ...(result.allow ? [] : [c.refusal(binding, result)])]
      .filter(Boolean)
      .join('\n');
    return text ? { injectSteps: [{ ephemeralMessage: text }] } : {};
  }
  if (name === 'Stop') {
    const binding = c.lookup(conversation);
    if (!binding || !c.openTurn(binding)) return {};
    t3Reconcile(c, binding);
    if (c.replaced(binding)) return {};
    // Work still running (a parent's helpers, anyone's background command) wakes the conversation again: its part is not over.
    if (input.fullyIdle === false) return {};
    const identity = hash([name, binding.turn, conversation, input.executionNum ?? 0]);
    if (!binding.parent && !input.error && input.terminationReason === 'NO_TOOL_CALL') {
      const attempt = await c.stopAttempt(binding);
      if (!attempt.allowStop) return { decision: 'continue', reason: attempt.message };
    }
    // A fully idle root (or T3 delegated helper in its own process) ends its turn and any native helper of its own.
    if (!binding.parent || binding.t3) await c.endHelpers(binding, identity);
    c.finish(binding, identity);
    return {};
  }
  check(name === 'PreToolUse', 'hook', 'This event has no installed hook handler.');
  check(Number.isSafeInteger(input.stepIdx), 'identity', 'This tool call has no stable step identity.');
  const { tool, toolArgs } = toolCall(input.toolCall);
  check(typeof tool === 'string' && tool, 'identity', 'Antigravity did not name this tool.');
  const binding = participant(c, input);
  // A participant whose part is over (its turn finished, or a helper woken after the limit) has no limit left to apply, and
  // agy has no kill mode to protect.
  if (!binding) return {};
  const receipt = c.runtimeFor(binding).receipt(binding.root),
    tracked = c.tracking(binding, receipt);
  if (receipt.closed?.reason === 'clarification-cap') return { decision: 'deny', reason: closedText(receipt, c.install.capabilities) };
  if (tracked) t3Reconcile(c, binding);
  if (await c.command(binding, tool, toolArgs, { cwd, tracked })) return {};
  if ((!tracked || !receipt.state) && !recoveryIssue(receipt)) {
    const issue = t3Sending(c, binding, tool, toolArgs, input.stepIdx);
    return issue ? { decision: 'deny', reason: 'HURRYUP: ' + issue } : {};
  }
  const status = statusTool(tool);
  if (status || controlTool(tool)) {
    // The MCP tool list is static. Every call is answered here, as the denial text the model reads; the MCP server never runs.
    return {
      decision: 'deny',
      reason: controlTool(tool) ? c.inactiveTool(binding, CONTROL_NAME) : c.status(binding, undefined, status)
    };
  }
  const t3 = t3Work(c, binding, tool, toolArgs, { claim: binding.keptTurn === binding.turn, cwd });
  const work = t3 ?? toolWork('antigravity', tool, toolArgs);
  // Policy only: reminders reach the model before its next call (PreInvocation), never through a tool decision.
  const result = await c.boundary(
    binding,
    {
      id: `tool:${hash([conversation, input.stepIdx, tool])}`,
      ...work,
      billable: work.billable ?? t3?.work !== 'close',
      remind: false
    },
    collectingDriver([], () => binding)
  );
  if (result.allow && t3?.work === 'delegate' && !t3.unjoinable) {
    const unnoted = t3Delegating(c, binding, tool, toolArgs, cwd);
    if (unnoted) return { decision: 'deny', reason: `HURRYUP: ${unnoted}` };
  }
  return result.allow ? {} : { decision: 'deny', reason: [c.refusal(binding, result), t3?.issue].filter(Boolean).join(' ') };
}
// Answered when the handler failed. PreToolUse explicitly denies. A failed
// PreInvocation tells the model to stop, and nothing else is changed.
export function hookFailure(input, error) {
  const text = `HURRYUP: ${safeError(error)}`;
  if (input?.hook_event_name === 'PreToolUse') return { decision: 'deny', reason: text };
  if (input?.hook_event_name === 'PreInvocation')
    return { injectSteps: [{ ephemeralMessage: `${text} Stop additional task work and tell the user why.` }] };
  return {};
}
export { STATUS_NAME };
