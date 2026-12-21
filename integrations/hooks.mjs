import {
  PRODUCT_TOOLS,
  QUESTION_TOOLS,
  PREFILLED,
  prefilled,
  toolWork,
  formAnswers,
  safeError,
  explicitRequest,
  collectingDriver
} from './common.mjs';
import { read as readRequest, withdrawal, revisionCommand, describeLimit } from '../src/intent.mjs';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, relative, isAbsolute } from 'node:path';
import { check, hash } from '../src/value.mjs';
import { reserveText, revisionText } from '../src/semantic.mjs';
import { limited } from '../src/runtime.mjs';
import { timeLeft, setDeadline, DEADLINE_RESERVE_MS } from '../src/store.mjs';
import { toolKey, syncTranscript, claudeProvider, transcriptVersion, namedModel, readCodexHelper } from './transcript.mjs';
import {
  metadata,
  waitForCodexHeader,
  codexParticipant,
  codexVersion,
  startCodexChild,
  followCodexTurn,
  codexTurnElsewhere,
  codexMessageRefusal,
  settleCodexHelpers,
  endCodexHelpers,
  codexHelperRead,
  settleInterrupted,
  admitCodexSpawn,
  recordCodexResult,
  codexTool,
  toCodexRoot,
  ROOT_WAITING,
  codexTypedShell,
  TYPED_SHELL,
  openCodexTerminal,
  closeCodexTerminal,
  codexTerminalOpen,
  clearCodexTerminals,
  TERMINAL_OPEN_ISSUE
} from './codex-lifecycle.mjs';
import { t3Turn, t3Work, t3Sending, t3Delegating, t3Joined, t3Reconcile, t3Housekeeping, T3_KEPT } from './t3.mjs';
import { delegationRefusal, clockSnapshot, PRICE_UNAVAILABLE } from '../src/core.mjs';

function codexConfirmation(receipt) {
  if (!limited(receipt) || receipt.awaiting || receipt.state.issues.some(issue => issue !== PRICE_UNAVAILABLE)) return;
  const { timeLimitMs, costLimit, persistent } = clockSnapshot(receipt.state);
  const limits = [];
  if (timeLimitMs !== null) limits.push(describeLimit('time', timeLimitMs));
  if (costLimit !== null) limits.push(describeLimit('cost', costLimit));
  if (!limits.length) return;
  const limit = limits.join(receipt.state.intent.rule.all ? ' and ' : ' or ');
  const reserved = reserveText(receipt.state);
  const reserve = reserved ? ` · ${reserved} reserved for wrap-up` : '';
  return `HURRYUP: ${limit} ${persistent ? 'persistent run' : 'limit'} active${reserve}.`;
}

// The MCP server's tools as the installer's registration names them.
function localTool(name) {
  const tool = String(name ?? '').replace(/^mcp__hurryup__/, '');
  return PRODUCT_TOOLS.includes(tool) ? tool : null;
}

// The host's selected model before its first response is in the transcript: Codex 0.147.0 and 0.157.0 hook inputs carry `model` (its provider
// is the rollout's session_meta.model_provider); Claude Code names its model override in its --model argument, else in ANTHROPIC_MODEL.
// args: the CLI's own command line, read only for a CLI T3 Code started (t3.mjs), which T3 gives no prompt there. Never guessed otherwise.
// Its words cannot be split back (processes.mjs), so the value of another argument may hold the text "--model": a --model
// is read only where the command line names one alone (T3 names the model once, and its own instructions never hold the
// text); with more than one the model is unknown.
function hostModel(host, input, args, env = process.env) {
  try {
    if (host === 'codex' && typeof input.model === 'string' && input.transcript_path) {
      const provider = metadata(input)?.model_provider;
      return typeof provider === 'string' ? { provider, model: input.model } : null;
    }
    const named = host === 'claude' ? ((args ?? '').match(/(?:^| )--model(?=[= ]|$)/g)?.length ?? 0) : 0;
    const model = host !== 'claude' || named > 1 ? null : named ? /(?:^| )--model[= ](\S+)/.exec(args)?.[1] : env.ANTHROPIC_MODEL;
    if (model) {
      const provider = claudeProvider(env);
      return provider ? { provider, model } : null;
    }
  } catch {
    /* Unknown: the first priced usage supplies the price instead. */
  }
  return null;
}

// Other CLIs run Claude Code's hooks too. Grok Build loads ~/.claude/settings.json (and trusted project .claude/settings.json)
// hooks by default ([compat.claude] hooks) and sends its own envelope: camelCase keys (hookEventName with its snake_case
// event name, sessionId, promptId, toolUseId, ...) plus snake_case aliases for some of them (hook_event_name with Claude's
// PascalCase name, session_id, tool_use_id; never prompt_id), a transcript_path to its own updates.jsonl, and GROK_HOOK_EVENT /
// GROK_SESSION_ID in the hook's environment. Claude Code never sends a camelCase key. Such a host was not checked with Hurry Up
// and has its own install target, so the hook does nothing there: no state, no blocking, no model-visible text.
// The environment alone is not enough (a CLI started from a Grok hook inherits it); it must name this payload's session.
export function foreignHost(input, env = process.env) {
  if (!input || typeof input !== 'object') return null;
  if (typeof input.hookEventName === 'string' || typeof input.sessionId === 'string') return 'grok';
  if (typeof env.GROK_HOOK_EVENT === 'string' && env.GROK_SESSION_ID && env.GROK_SESSION_ID === input.session_id) return 'grok';
  // Cursor's hook input names its version on every event.
  if (typeof input.cursor_version === 'string') return 'cursor';
  return null;
}

// A Grok Build prompt that asks for a limit while Hurry Up is installed for Claude Code but not for Grok Build: one note for the
// user (a Grok hook systemMessage is shown to the user and never reaches the model), so nobody believes a limit is enforced.
// Nothing when the prompt sets no limit, inside a helper, or when a Grok Build installation covers this directory.
export const GROK_NOT_INSTALLED =
  "Hurry Up isn't installed for Grok Build, so no limit is enforced here. To use it, run `hurry-up install --host grok --scope global` and restart Grok.";
export function foreignNote(install, input, env = process.env) {
  if (install?.host !== 'claude' || foreignHost(input, env) !== 'grok') return null;
  if (input.hook_event_name !== 'UserPromptSubmit' || typeof input.prompt !== 'string' || typeof input.subagentType === 'string')
    return null;
  const explicit = explicitRequest(input.prompt);
  if (install.activation === 'explicit' && !explicit) return null;
  try {
    if (readRequest(input.prompt, { explicit }).status === 'inactive') return null;
  } catch {
    return null;
  }
  return grokInstalled(install, typeof input.cwd === 'string' ? input.cwd : null) ? null : GROK_NOT_INSTALLED;
}
export function grokInstalled(install, cwd) {
  let names = [];
  try {
    names = readdirSync(dirname(install.directory));
  } catch {
    return false;
  }
  return names.some(name => {
    try {
      const r = JSON.parse(readFileSync(`${dirname(install.directory)}/${name}/receipt.json`, 'utf8'));
      if (r.host !== 'grok') return false;
      if (r.scope === 'global') return true;
      const rel = cwd && typeof r.project === 'string' ? relative(r.project, cwd) : null;
      return rel !== null && !rel.startsWith('..') && !isAbsolute(rel);
    } catch {
      return false;
    }
  });
}

/** Native command-hook handler shared only where the two hosts publish matching fields. */
export async function hook(c, input) {
  if (c.install.host !== 'codex' || input.hook_event_name !== 'SessionEnd') return commandHook(c, input);
  // Codex caps this one hook at three seconds, including Node startup. The
  // standalone entry's deadline is relative to process start. Preserve tighter limits.
  const now = performance.now(),
    prior = now + timeLeft(Infinity) + DEADLINE_RESERVE_MS;
  setDeadline(Math.min(prior, Number.isFinite(prior) ? 2700 : now + 2700));
  try {
    return await commandHook(c, input);
  } finally {
    setDeadline(prior);
  }
}
async function commandHook(c, input) {
  const host = c.install.host,
    name = input.hook_event_name;
  check(['codex', 'claude'].includes(host) && typeof name === 'string', 'hook', 'Invalid command-hook input.');
  const received = name === 'UserPromptSubmit' ? c.runtime.now() : undefined;
  if (host === 'codex') await waitForCodexHeader(input);
  if (name === 'SessionEnd') {
    // SessionEnd has no reliable prompt identity and may arrive without Stop after a host error or user exit. It ends this
    // root. Helpers run inside the host process, so they end with it: a helper the host stopped without SubagentStop (Claude
    // TaskStop) or left mid-request at exit (Codex exec) could otherwise never finish, and uninstall would stay blocked.
    // Only a reason that ends the process ends the helpers: Claude 2.1.281's SessionEnd reasons are clear, resume, logout,
    // prompt_input_exit and other (-p exit); clear and resume keep the process, and an unknown reason is treated like them. Codex
    // 0.147.0's and 0.157.0's reasons are not documented; there only clear and resume keep helpers.
    if (input.agent_id) return {};
    const binding = c.lookup(host === 'codex' ? codexParticipant(input) : input.session_id);
    if (!binding || (binding.parent && !binding.t3)) return {};
    // A native session T3 Code has since continued the request in another (t3.mjs) ends neither the request nor its helpers.
    if (c.replaced(binding)) {
      await syncTranscript(c, binding, input);
      return {};
    }
    const identity = hash([name, binding.turn, binding.agent]);
    const ends =
      host === 'claude' ? ['prompt_input_exit', 'logout', 'other'].includes(input.reason) : !['clear', 'resume'].includes(input.reason);
    // A Codex session's helpers of earlier requests run in the same process: they end with it too, each read once more for its
    // own request (codex-lifecycle.mjs).
    // Settlement and usage can still arrive on a finished participant. Commit the root's
    // finish before optional transcript reconciliation can exhaust Codex's short deadline.
    if (host === 'codex') c.finish(binding, identity);
    if (host === 'codex' && ends) await endCodexHelpers(c, binding, identity);
    if (ends) await c.endHelpers(binding, identity);
    if (host === 'codex' && ends) clearCodexTerminals(c, input.session_id);
    await syncTranscript(c, binding, input);
    if (host !== 'codex') c.finish(binding, identity);
    return {};
  }
  const session = input.session_id,
    turn = host === 'codex' ? input.turn_id : input.prompt_id;
  const participant = host === 'codex' ? codexParticipant(input) : (input.agent_id ?? session);
  // T3 Code's own background calls through Codex (titles, branch names, commit messages) are not the user's work: Hurry Up
  // does nothing in them (t3.mjs). Such a session never has a binding, so only a session without one is checked.
  if (host === 'codex' && !c.lookup(participant) && t3Housekeeping(host, c.t3()?.args)) return {};
  let binding;
  const texts = [];
  const driver = collectingDriver(texts, () => binding);
  if (name === 'UserPromptSubmit') {
    check(typeof input.prompt === 'string' && turn, 'identity', 'This CLI did not provide a stable current prompt identity.');
    // A child prompt or a replay is never a new independent root. A bound Codex helper's new turn continues it only where its
    // own request started that turn (codex-lifecycle.mjs), which decides its revival.
    if (host === 'codex' && input.agent_id && !c.lookup(participant)) binding = startCodexChild(c, input);
    else if (host === 'codex' && input.agent_id) await followCodexTurn(c, input);
    // Claude Code names its version on each transcript row (none before a session's first row). Codex is asked through its
    // running program: its rollout's session_meta names the version that started the session, which a resumed session may not
    // run in. An untested version is named in a request that sets a limit.
    c.noteHost(host === 'claude' ? transcriptVersion(input.transcript_path) : (c.runningVersion() ?? codexVersion(input)));
    // Inside T3 Code a root turn is read from T3's records (t3.mjs): the user's own message is read for limits; a turn T3
    // starts to continue the request (a delegated task's result, a notice, a resume) continues it; a delegated task's first
    // turn joins the request it was started in; a verified relay can arm an unarmed root; anything Hurry Up
    // cannot match refuses a limit. Validate a T3 helper again on each follow-up.
    const existingHelper = c.lookup(participant);
    const t3 = input.agent_id || (existingHelper?.parent && !existingHelper.t3) ? null : await t3Turn(c, input, participant);
    if (t3?.block) return { decision: 'block', reason: `HURRYUP: ${t3.block}` };
    // A Claude turn that starts with a background task's notice continues the request, unless T3 recorded a message from the
    // user or an agent for it.
    const notified =
      !input.agent_id &&
      ((host === 'claude' && input.prompt.startsWith('<task-notification>')) ||
        ((revisionCommand(input.prompt) || withdrawal(input.prompt)) &&
          (input.scheduledTaskId ||
            input.scheduled_task_id ||
            input.notification ||
            input.senderThreadId ||
            input.linkedSender ||
            input.delegatedCompletion ||
            [input.source, input.prompt_source, input.role, input.createdBy].some(origin => origin && origin !== 'user')))) &&
      !t3?.recorded &&
      !(t3?.kind && t3.kind !== 'continue');
    // A turn Hurry Up cannot match to T3's records may continue the request: one already under a limit, or waiting for the
    // user's answer, keeps it (never ended, and never answered, by text Hurry Up could not match).
    const kept = Boolean(t3?.issue && !notified && c.limiting(participant));
    // An agent's message never answers Hurry Up's question: while it waits, that run continues the request, still asking.
    const asked =
      t3?.kind === 'agent' &&
      Boolean(t3.from || (c.lookup(participant) && !c.lookup(participant).parent && c.question(c.lookup(participant))));
    // T3 may continue a request in a native session of its own, or in one that ran another request of the thread (t3.mjs): from
    // names the request, and that other request is over.
    const from = t3?.from,
      before = from && c.lookup(participant);
    if (before && hash(before.root) !== hash(from.root)) await c.supersede(participant, turn);
    if (notified || kept) binding = c.continueRoot(participant, turn, from, t3?.t3 ?? null, { kept });
    else if (t3?.kind === 'continue' || asked) binding = c.continueRoot(participant, turn, from, t3.t3);
    else if (t3?.kind === 'helper') {
      binding = c.attach(t3.parent, participant, turn, { t3: t3.t3 });
      // A helper T3's records showed joined: the note its parent left for it is done with (t3.mjs).
      if (t3.t3.thread) t3Joined(c, input, binding, t3.task);
    }
    // A new turn identity means the session's earlier turn is over, even without its Stop (the user interrupted it: neither
    // CLI reports that). What the user types while a turn runs keeps that turn's identity (steer).
    else if (!input.agent_id) await c.supersede(participant, turn, t3?.reply ? `t3:${t3.reply}` : undefined, t3 ? t3.text : input.prompt);
    // A new Codex request whose session still has a terminal-reading shell open cannot be enforced (codex-lifecycle.mjs): the
    // limit is refused, as T3's unsupported setups are, until the user exits the shell. A T3 issue, if any, comes first.
    const issue = host === 'codex' && !input.agent_id && codexTerminalOpen(c, session) ? TERMINAL_OPEN_ISSUE : null;
    // A continuation, replay or steer keeps the limit. A typed answer can activate it in the same turn.
    const existing = host === 'codex' && !binding && !input.agent_id ? c.lookup(participant, turn) : null;
    const confirm = host === 'codex' && !input.agent_id && !binding && (!existing || c.question(existing));
    let revision;
    const onRevision = record => {
      revision = record;
    };
    binding ??= t3
      ? c.receive(participant, turn, t3.text ?? ((t3.issue ?? issue) ? input.prompt : ''), {
          onRevision,
          received,
          cwd: input.cwd,
          userInput: t3.kind === 'user' || Boolean(t3.issue && !notified),
          relayOnly: t3.relayOnly,
          steer: true,
          ...((t3.issue ?? issue) ? { issue: t3.issue ?? issue } : {}),
          ...(t3.t3 ? { t3: t3.t3 } : {}),
          ...(t3.reply ? { reply: `t3:${t3.reply}` } : {}),
          ...(t3.from !== undefined ? { from: t3.from } : {})
        })
      : c.receive(participant, turn, input.prompt, {
          onRevision,
          received,
          cwd: input.cwd,
          userInput: !notified && !input.agent_id,
          steer: true,
          ...(issue ? { issue } : {}),
          ...(host === 'codex' && input.agent_id ? { revive: false } : {})
        });
    if (t3?.relay && !issue) await c.armRelay(binding, t3);
    await c.select(binding, () => hostModel(host, input, c.t3()?.args) ?? c.selectedModel(binding), namedModel(host, input));
    await syncTranscript(c, binding, input);
    // A helper may have booted through the reserve or the deadline. Give it the current
    // policy before its first model request, including a stop instruction when due.
    if (t3?.kind === 'helper' && binding.owner && limited(c.runtimeFor(binding).receipt(binding.root)))
      await c.boundary(binding, { id: 't3-start:' + hash([binding.agent, binding.turn]), work: 'tick' }, driver);
    const guidance = [kept ? T3_KEPT : null, c.guidance(binding), ...texts].filter(Boolean).join('\n');
    let systemMessage;
    if (guidance && !binding.parent) {
      if (host === 'claude') systemMessage = guidance;
      else {
        const receipt = c.runtimeFor(binding).receipt(binding.root);
        if (receipt.closed?.reason === 'clarification-cap') systemMessage = guidance;
        else if (revision && receipt.revisions?.at(-1)?.turn === revision.turn) systemMessage = revisionText(receipt);
        else if (confirm) systemMessage = codexConfirmation(receipt);
      }
    }
    return guidance
      ? {
          ...(systemMessage ? { systemMessage } : {}),
          hookSpecificOutput: { hookEventName: name, additionalContext: guidance }
        }
      : {};
  }
  if (name === 'SubagentStart') {
    if (host === 'codex') await followCodexTurn(c, input);
    binding = host === 'codex' ? startCodexChild(c, input) : c.attach(c.require(session, turn), input.agent_id);
    if (!limited(c.runtimeFor(binding).receipt(binding.root))) return {};
    await syncTranscript(c, binding, host === 'codex' ? input : { ...input, transcript_path: null });
    await c.boundary(binding, { id: `start:${hash([session, turn, input.agent_id])}`, work: 'tick' }, driver);
    if (!texts.length)
      texts.push(
        'HURRYUP: You share the original root limits from your first moment. Do not reset them. Return useful results to your parent.'
      );
    return { hookSpecificOutput: { hookEventName: name, additionalContext: texts.join('\n') } };
  }
  // Codex starts turns of its own with no prompt hook (a /goal it keeps working on, a message waking a waiting agent): an
  // unseen turn of a root session continues its latest request; a helper's continues it only where its own request started it.
  if (host === 'codex' && input.agent_id) await followCodexTurn(c, input);
  // A tool result or the end of a helper's turn another request started (codex-lifecycle.mjs): its usage is that request's,
  // so the helper's own request is only read once more, and nothing else changes.
  if (host === 'codex' && input.agent_id && codexTurnElsewhere(c, input)) {
    await readCodexHelper(c, c.require(participant), input.agent_transcript_path ?? input.transcript_path);
    return {};
  }
  binding = (!input.agent_id && !c.lookup(participant, turn) && c.continueRoot(participant, turn)) || c.require(participant, turn);
  // A T3 helper that joined from its parent's note is checked against T3's records once they can be read (t3.mjs).
  t3Reconcile(c, binding);
  await c.select(binding, () => hostModel(host, input, c.t3()?.args) ?? c.selectedModel(binding), namedModel(host, input));
  const synced = await syncTranscript(c, binding, input);
  if (name === 'Stop' || name === 'SubagentStop') {
    // Only a voluntary root Stop can request another model turn. A root waiting for the user's answer ends this
    // turn and shows the question; the next user turn answers it with the clock and usage carried over.
    // An earlier turn's late Stop (each hook is its own process) does not end the turn the CLI has since continued the request in,
    // nor does a late Stop of a native session T3 Code has since continued the request in another (t3.mjs).
    const current = (!binding.parent || binding.t3) && c.lookup(participant);
    if (current && current.turn !== binding.turn && hash(current.root) === hash(binding.root)) return {};
    if (c.replaced(binding)) return {};
    if (name === 'Stop' && !binding.parent) {
      const block = await c.stopBlock(binding);
      if (block) return block;
    }
    // Codex runs no stop hook for a helper whose turn a native interrupt ended: at a root turn's end, such helpers of the session
    // finish too, whichever request they work for.
    if (host === 'codex' && name === 'Stop' && (!binding.parent || binding.t3)) await settleCodexHelpers(c, binding);
    const question = !binding.parent && c.question(binding),
      summary = question ? null : c.runtimeFor(binding).summary(binding.root, 'best available result');
    c.finish(binding, hash([name, turn, input.agent_id ?? session]));
    // A Codex helper's file its stop hook has just read whole needs no reading again until it grows (codex-lifecycle.mjs).
    if (host === 'codex' && name === 'SubagentStop' && binding.parent) codexHelperRead(c, binding, synced);
    return question ? { systemMessage: `HURRYUP: Waiting for the user's answer: ${question}` } : summary ? { systemMessage: summary } : {};
  }
  check(['PreToolUse', 'PostToolUse', 'PostToolUseFailure'].includes(name), 'hook', 'This event has no installed hook handler.');
  check(typeof input.tool_use_id === 'string', 'identity', 'This tool boundary has no stable tool-call identity.');
  const productTool = localTool(input.tool_name);
  if (name === 'PreToolUse' && productTool) {
    // The MCP tool list is static. A call with no effect (the deprecated control tool, or status without a budget) is
    // denied with its text as the result: no stored result or observation, and the MCP server never runs.
    const inactive = c.inactiveTool(binding, productTool);
    if (inactive) return { hookSpecificOutput: { hookEventName: name, permissionDecision: 'deny', permissionDecisionReason: inactive } };
    const text = c.authorizeStatus(binding, productTool, input.tool_input);
    return { hookSpecificOutput: { hookEventName: name, permissionDecision: 'allow', additionalContext: text } };
  }
  // Defensive: a denied no-op product-tool call records nothing, even if the host reports a post-tool event for it.
  if (productTool && c.inactiveTool(binding, productTool)) return {};
  if (host === 'codex' && name === 'PostToolUse') {
    recordCodexResult(c, binding, input);
    closeCodexTerminal(c, input);
    await settleInterrupted(c, binding, input);
  }
  // T3 Code's own tools (t3.mjs): only verified local delegations can share the limit.
  // Cancelling or stopping work through T3 spends nothing itself, so no unknown cost can refuse it.
  // Codex sends a review-only preview without executing the tool or reporting a result. Check policy,
  // but only a call that can actually run may claim a T3 request or leave a helper note.
  const preview = name === 'PreToolUse' && host === 'codex' && input.review_only === true;
  const executing = name === 'PreToolUse' && !preview;
  const t3 = t3Work(c, binding, input.tool_name, input.tool_input, {
    claim: executing && binding.keptTurn === binding.turn,
    cwd: input.cwd
  });
  // A question form the agent opens while Hurry Up waits for the user's answer asks the user, as the agent was told to (and
  // stays that once answered). The user's answer in it answers Hurry Up's question before this boundary, so what the agent is
  // told follows from the answer: the limit, a limit already reached, or another question.
  const tool = host === 'codex' ? codexTool(input.tool_name) : input.tool_name,
    form = `form:${hash([String(turn), String(input.tool_use_id)])}`;
  const commandKey = { sessionCommand: hash([binding.root, binding.agent, binding.turn, tool, input.tool_use_id]) };
  if (name !== 'PreToolUse' && !t3 && !input.tool_target_is_remote && c.bindings.read(commandKey)) return {};
  if (name === 'PreToolUse' && !t3 && !input.tool_target_is_remote) {
    const command = await c.command(binding, tool, input.tool_input, {
      preview,
      cwd: input.cwd,
      driver,
      expectation: toolKey(binding.agent, input.tool_use_id),
      afterArm: async () => {
        await c.select(binding, () => hostModel(host, input, c.t3()?.args) ?? c.selectedModel(binding), namedModel(host, input));
        await syncTranscript(c, binding, input);
      }
    });
    if (command) {
      if (!preview) c.bindings.transaction(commandKey, () => ({ value: true }));
      return {
        hookSpecificOutput: {
          hookEventName: name,
          // Claude runs its own shell wrapper. Pass the per-call grant through its updated input
          // without overriding the user's tool permission decision.
          ...(c.policy.updatedInput ? { updatedInput: input.tool_input } : {}),
          ...(command.text ? { additionalContext: command.text } : {})
        }
      };
    }
  }
  const asking = !binding.parent && QUESTION_TOOLS[host]?.includes(tool) && (Boolean(c.question(binding)) || c.answered(binding, form));
  // Only the user fills in the form: Claude Code's AskUserQuestion accepts answers the agent wrote (it shows the form and
  // replaces them with the user's), and those are refused so that none can be taken for the user's.
  if (name === 'PreToolUse' && asking && host === 'claude' && prefilled(input.tool_input))
    return { hookSpecificOutput: { hookEventName: name, permissionDecision: 'deny', permissionDecisionReason: `HURRYUP: ${PREFILLED}` } };
  // Claude can deliver cron prompts through UserPromptSubmit without an
  // origin field. Refuse an agent-authored control before it is scheduled.
  if (
    name === 'PreToolUse' &&
    host === 'claude' &&
    tool === 'CronCreate' &&
    (withdrawal(input.tool_input?.prompt) || revisionCommand(input.tool_input?.prompt))
  )
    return {
      hookSpecificOutput: {
        hookEventName: name,
        permissionDecision: 'deny',
        permissionDecisionReason: 'HURRYUP: Only the user can change a running limit. Do not schedule limit controls.'
      }
    };
  // Codex send_input reaches the root as a user prompt. Protect controls from helpers and self-sends.
  if (name === 'PreToolUse' && host === 'codex' && toCodexRoot(tool, input.tool_input, binding)) {
    const main = binding.parent ? c.lookup(binding.parentSession ?? binding.root.session) : binding;
    if (main && !main.parent) {
      const items = Array.isArray(input.tool_input?.items) ? input.tool_input.items.map(item => item?.text ?? '') : [];
      const reason = c.question(main)
        ? ROOT_WAITING
        : c.limiting(main.session) &&
            [input.tool_input?.message, ...items, items.join(''), items.join(' '), items.join('\n')].some(
              text => withdrawal(text) || revisionCommand(text)
            )
          ? 'Only the user may withdraw or change the Hurry Up limit. Send an ordinary message to the main agent.'
          : null;
      if (reason)
        return {
          hookSpecificOutput: { hookEventName: name, permissionDecision: 'deny', permissionDecisionReason: `HURRYUP: ${reason}` }
        };
    }
  }
  // A Codex message to an agent working for another request is refused while either request has a limit: the work it would
  // start or join is not this request's, and would be counted for the other (codex-lifecycle.mjs).
  const elsewhere = name === 'PreToolUse' && host === 'codex' ? codexMessageRefusal(c, binding, input) : null;
  if (elsewhere)
    return { hookSpecificOutput: { hookEventName: name, permissionDecision: 'deny', permissionDecisionReason: `HURRYUP: ${elsewhere}` } };
  const reply = name === 'PostToolUse' && asking ? formAnswers(host, input) : null,
    answered = reply && c.answer(binding, form, reply);
  // An answer that sets a cost limit counts the usage so far before this boundary.
  if (answered && !answered.duplicate) {
    await c.select(binding, () => hostModel(host, input, c.t3()?.args) ?? c.selectedModel(binding), namedModel(host, input));
    await syncTranscript(c, binding, input);
  }
  // A shell Codex starts on its terminal runs what write_stdin types into it unseen (codex-lifecycle.mjs): outside the limit.
  const typed = host === 'codex' && !t3 && !asking && codexTypedShell(tool, input.tool_input);
  const work =
    t3 ??
    (asking
      ? { work: 'report' }
      : typed
        ? { work: 'delegate', unjoinable: true }
        : toolWork(host, productTool ?? tool, input.tool_target_is_remote ? null : input.tool_input));
  const event = {
    id: `${preview ? 'PreToolUseReview' : name}:${input.tool_use_id}`,
    work: work.work,
    billable: work.billable ?? t3?.work !== 'close',
    ...(preview ? { remind: false, preview: true } : {}),
    ...(work.unjoinable ? { unjoinable: true } : {})
  };
  const interruptedFailure = name === 'PostToolUseFailure' && input.is_interrupt === true;
  const result =
    name === 'PreToolUse' || productTool || interruptedFailure
      ? await c.boundary(binding, event, driver)
      : await c.afterTool(
          binding,
          event,
          driver,
          tool,
          input.error ? { error: input.error } : input.tool_response,
          name === 'PostToolUseFailure' || input.is_error === true,
          input.tool_input
        );
  if (host === 'codex' && executing) admitCodexSpawn(c, binding, input, result.allow);
  // A terminal-reading shell Codex is allowed to open (no limit refused it) keeps running: record it so a limit set later in
  // this session, which cannot see what write_stdin types into it, is refused until it is closed (codex-lifecycle.mjs).
  if (host === 'codex' && executing && result.allow && typed) openCodexTerminal(c, input);
  // A T3 helper started under a limit is noted, so that it joins the limit even if T3's records cannot be read then (t3.mjs);
  // one that cannot be noted is refused.
  const unnoted =
    executing && result.allow && t3?.work === 'delegate' && !t3.unjoinable
      ? t3Delegating(c, binding, input.tool_name, input.tool_input, input.cwd)
      : executing && result.allow && t3?.unjoinable
        ? t3Sending(c, binding, input.tool_name, input.tool_input, input.tool_use_id)
        : null;
  if (unnoted)
    return {
      hookSpecificOutput: {
        hookEventName: name,
        permissionDecision: 'deny',
        permissionDecisionReason: [...texts, `HURRYUP: ${unnoted}`].join('\n')
      }
    };
  if (answered) texts.unshift(...[c.guidance(binding)].filter(Boolean));
  const text = texts.join('\n'),
    outside =
      !result.allow && result.policy?.admissionReason === 'delegation-unjoinable'
        ? `HURRYUP: ${delegationRefusal(result.policy)}${t3?.issue ? ' ' + t3.issue : ''}${typed ? ` ${TYPED_SHELL}` : ''}`
        : '';
  if (name === 'PreToolUse')
    return {
      hookSpecificOutput: {
        hookEventName: name,
        ...(result.allow
          ? {}
          : {
              permissionDecision: 'deny',
              permissionDecisionReason: [text, outside].filter(Boolean).join('\n') || 'HURRYUP: Stop additional task work.'
            }),
        ...(text ? { additionalContext: text } : {})
      }
    };
  return text
    ? {
        ...(answered && (host === 'claude' || answered.capped) ? { systemMessage: text } : {}),
        hookSpecificOutput: { hookEventName: name, additionalContext: text }
      }
    : {};
}
export function hookFailure(input, error) {
  const text = `HURRYUP: ${safeError(error)}`;
  if (input?.hook_event_name === 'PreToolUse')
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: text } };
  if (input?.hook_event_name === 'UserPromptSubmit') return { decision: 'block', reason: text };
  return { continue: false, stopReason: text };
}
