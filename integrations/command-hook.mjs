import { dirname, join } from 'node:path';
import { Store, read, verifyPrivateDirectories, clock, timeLeft } from '../src/store.mjs';
import { hash, id, safeError, sameBoot } from '../src/value.mjs';
import { Runtime, checkContinuation } from '../src/runtime.mjs';
import { validate } from '../src/core.mjs';
import { codexHeader } from './transcript-file.mjs';
import { canonicalPath } from '../src/config.mjs';
import { routeOwners, registryRoute } from './routing.mjs';
import { t3Server } from './t3-evidence.mjs';
import { hostAncestor } from './processes.mjs';
import { checkShellOwner } from './session-command.mjs';
import { codexTypedShell, sessionCommand, shellTool, toolCommand } from './shell.mjs';
import { toolWork } from './tool-work.mjs';

export function hookFailure(input, error) {
  const text = `HURRYUP: ${safeError(error)}`;
  if (input?.hook_event_name === 'PreToolUse')
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: text } };
  if (input?.hook_event_name === 'UserPromptSubmit') return { decision: 'block', reason: text };
  return { continue: false, stopReason: text };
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

// Only ordinary root work can be a no-op. Commands, delegation, interactive shells,
// forms, helpers and unknown tools need the full handler even before activation.
const ordinary = {
  codex: /^(?:functions\.)?(?:exec_command|shell_command|Bash|apply_patch|read_file|view_image|update_plan)$/,
  claude: /^(?:Bash|Read|Write|Edit|MultiEdit|Glob|Grep|WebFetch|WebSearch|TodoWrite)$/
};
export function inactiveTool(install, input) {
  const host = install?.host,
    name = input?.hook_event_name;
  if (
    typeof host !== 'string' ||
    !Object.hasOwn(ordinary, host) ||
    !['PreToolUse', 'PostToolUse'].includes(name) ||
    typeof input.tool_name !== 'string' ||
    !ordinary[host].test(input.tool_name) ||
    input.agent_id != null ||
    input.review_only ||
    input.tool_target_is_remote ||
    foreignHost(input)
  )
    return null;
  try {
    const session = id(input.session_id),
      turn = id(host === 'codex' ? input.turn_id : input.prompt_id);
    id(input.tool_use_id);
    const tool = input.tool_name.replace(/^functions\./, '');
    const args = input.tool_input;
    // Incomplete shell results must reach launch settlement and terminal cleanup.
    if (name === 'PostToolUse' && shellTool(tool) && (!args || Array.isArray(args) || !toolCommand(tool, args)?.trim())) return null;
    if (host === 'codex' && codexTypedShell(tool, args)) return null;
    // Installed launchers can also have an absolute alias known only to this profile.
    if (sessionCommand(tool, args, install.launcherIdentity)) return null;
    const work = toolWork(host, tool, args);
    if (work.work !== 'task' || work.unjoinable) return null;
    if (host === 'codex' && input.transcript_path != null) {
      const meta = codexHeader(input.transcript_path);
      if (meta?.id !== session || (meta.session_id ?? meta.id) !== session) return null;
    }
    if (!inactiveRoot(install, input, session, turn, tool) || timeLeft(1) <= 0) return null;
    return name === 'PreToolUse' ? { hookSpecificOutput: { hookEventName: name } } : {};
  } catch {
    // The normal handler owns recovery, retries, and the host-specific refusal.
    return null;
  }
}

function inactiveRoot(install, input, session, turn, tool) {
  const { directory, runtimeDirectory, installationId, host } = install;
  if (
    install.version !== 1 ||
    !/^[a-f0-9]{24}$/.test(installationId) ||
    !install.capabilities ||
    !/^[a-f0-9]{64}$/.test(install.payloadHash) ||
    runtimeDirectory !== join(directory, 'runtime')
  )
    return false;
  const bindings = new Store(join(runtimeDirectory, 'bindings'));
  const store = new Store(join(runtimeDirectory, 'turns'));
  const ancestor = hostAncestor(host);
  const server = t3Server(host, ancestor?.pid);
  if (server?.unknown) return false;
  const routes = server?.stateDir ? new Store(join(dirname(dirname(directory)), 't3', hash(canonicalPath(server.stateDir)))) : bindings;
  const paths = [directory, runtimeDirectory, bindings.directory, store.directory];
  if (routes !== bindings) {
    paths.push(routes.directory);
    if (process.platform === 'win32') paths.push(server.stateDir);
  }
  verifyPrivateDirectories(paths, process.platform, { required: true });
  const loaded = JSON.parse(read(join(directory, 'loaded.json')));
  if (loaded?.version !== 1 || loaded.installationId !== installationId || loaded.payloadHash !== install.payloadHash) return false;
  const record = bindings.read({ session }),
    binding = record?.current;
  const root = { agent: session, host, installation: installationId, session, turn };
  if (
    record?.version !== 1 ||
    record.pending ||
    record.abort ||
    !binding ||
    binding.parent !== null ||
    binding.session !== session ||
    binding.turn !== turn ||
    binding.agent !== session ||
    binding.serving ||
    (binding.owner !== undefined && binding.owner !== installationId) ||
    hash(binding.root) !== hash(root) ||
    hash(record.turns[hash(turn)]) !== hash(binding)
  )
    return false;
  if (input.hook_event_name === 'PostToolUse') {
    if (host === 'codex' && bindings.read({ codexTerminals: session })?.[hash(input.tool_use_id)]) return false;
    if (bindings.read({ sessionCommand: hash([root, session, turn, tool, input.tool_use_id]) })) return false;
  }
  if (binding.t3) {
    // A local root must still own its T3 request and have a cursor for replay on later activation.
    const { thread, request } = binding.t3;
    if (!thread || !request) return false;
    const owner = registryRoute(routeOwners(routes, thread), { t3: thread, request });
    if (!owner || hash(owner) !== hash(binding)) return false;
    if (
      !bindings
        .read({ unarmedTranscripts: hash(root) })
        ?.some(row => row.session === session && row.path === (input.transcript_path ?? null))
    )
      return false;
  }
  if (host === 'codex' && input.hook_event_name === 'PreToolUse' && shellTool(tool))
    checkShellOwner(ancestor?.pid ?? process.ppid, binding);
  // Serialize the decision with arm, recovery and replacement, exactly like a boundary.
  // Never cache inactivity between processes or infer it from absent state.
  const inspect = () => {
    const receipt = new Runtime({ store }).receipt(root);
    if (
      receipt.state !== null ||
      receipt.request !== null ||
      receipt.reading.status !== 'inactive' ||
      receipt.awaiting !== false ||
      receipt.closed ||
      receipt.commandIssue ||
      receipt.removing ||
      receipt.armed ||
      receipt.hostIssue ||
      receipt.reading.persistent !== false ||
      Object.keys(receipt.reading.limits).length ||
      receipt.runId !== binding.runId ||
      receipt.promptHash !== binding.captureHash ||
      receipt.clarifications.length ||
      Object.keys(receipt.effects).length
    )
      return false;
    checkContinuation(receipt);
    const baseline = validate(receipt.baseline);
    const who = baseline.people[session];
    if (
      hash(baseline.root) !== hash(root) ||
      who.active !== true ||
      who.parent !== null ||
      baseline.triggered ||
      baseline.intent.persistent ||
      who.epoch !== binding.epoch ||
      baseline.controlGeneration !== binding.controlGeneration ||
      Object.keys(baseline.intent.limits).length
    )
      return false;
    const saved = receipt.hosts?.[session];
    if (!ancestor) return saved === undefined;
    return saved?.pid === ancestor.pid && saved.started === ancestor.started && sameBoot(saved.boot, clock().boot);
  };
  return store.withLock(root, inspect, { create: false });
}
