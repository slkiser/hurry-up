import { admit, nativeBinding, publishRoute, resolveRoute } from './routing.mjs';
import { importLegacyRoutes, ownerTurns, installationId } from './ownership.mjs';
import { stripVTControlCharacters } from 'node:util';
import { sessionCommand, shellTool, toolCommand } from './shell.mjs';
import { checkShellOwner, prepareCommand } from './session-command.mjs';
import { armIntent, firstLine, invocation, relayReading, revisionCommand } from '../src/intent.mjs';
import { join, dirname, basename, isAbsolute, resolve } from 'node:path';
import { appendFileSync, statSync, existsSync, renameSync, unlinkSync, realpathSync, readFileSync } from 'node:fs';
import { contract, discover } from './registry.mjs';
import { Runtime, dispatch, limited, canWithdraw, canRevise, checkContinuation } from '../src/runtime.mjs';
import { USER_DEFAULTS, canonicalPath, isPathDisabled, loadProjectConfig, loadUserConfig, toCoreOptions } from '../src/config.mjs';
import {
  pricingRemedy,
  tick,
  formatClock,
  report,
  reminder,
  values,
  delegationRefusal,
  fitSentences,
  participantDepth
} from '../src/core.mjs';
import { Store, read, write, privateDirectory, verifyPrivateDirectories, locked, safePath, clock, timeLeft } from '../src/store.mjs';
import { check, hash, id, safeError, sameBoot } from '../src/value.mjs';
import { catalog, snapshot, sizeTokens, estimate, TOKEN_FIELDS } from '../src/pricing.mjs';
import { snapshotFacts, constraintFacts, activityFacts, policyFacts } from './observations.mjs';
import {
  CONTROL_NAME,
  CONTROL_SCHEMA,
  CLOCK_NAME,
  CLOCK_DESCRIPTION,
  STATUS_NAME,
  CONTROL_DESCRIPTION,
  STATUS_DESCRIPTION,
  closedText,
  INACTIVE_TOOL_TEXT,
  CONTROL_DEPRECATED
} from '../src/semantic.mjs';
import { hostAncestor, processRow } from './processes.mjs';
import { t3Server, t3ShellWork, T3_DRIVERS, T3_ISSUES } from './t3.mjs';

export {
  CONTROL_NAME,
  CONTROL_SCHEMA,
  CLOCK_NAME,
  CLOCK_DESCRIPTION,
  STATUS_NAME,
  CONTROL_DESCRIPTION,
  STATUS_DESCRIPTION,
  INACTIVE_TOOL_TEXT,
  CONTROL_DEPRECATED,
  safeError
};
export const READ_TOOLS = Object.freeze([STATUS_NAME, CLOCK_NAME]);
export const PRODUCT_TOOLS = Object.freeze([CONTROL_NAME, ...READ_TOOLS]);
export const nativeId = value => {
  id(String(value));
  return String(value);
};
// Diagnostic observations rotate at OBSERVATION_LIMIT bytes, keeping OBSERVATION_ROTATIONS older files (observations.1.jsonl is
// the newest of them), so the log stays bounded. They are diagnostics only: a failed write never affects enforcement; it is
// recorded in diagnostics.json for hurry-up status.
export const OBSERVATION_LIMIT = 32 * 1024 * 1024,
  OBSERVATION_ROTATIONS = 2,
  OBSERVATIONS = 'observations.jsonl',
  DIAGNOSTICS = 'diagnostics.json';
export const rotatedObservations = directory =>
  Array.from({ length: OBSERVATION_ROTATIONS }, (_, i) => join(directory, `observations.${i + 1}.jsonl`));
// The longest a hook waits for the running host's program to print its version (runningVersion).
export const VERSION_WAIT_MS = 2000;
export function appendObservation(directory, line, limit = OBSERVATION_LIMIT) {
  const path = join(directory, OBSERVATIONS);
  safePath(path);
  check(Buffer.byteLength(line) <= limit, 'capacity', 'A Hurry Up diagnostic observation exceeds its safe size.');
  if (existsSync(path) && statSync(path).size + Buffer.byteLength(line) > limit) {
    const older = rotatedObservations(directory);
    for (const p of older) safePath(p);
    try {
      unlinkSync(older.at(-1));
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    for (let i = older.length - 1; i > 0; i--) if (existsSync(older[i - 1])) renameSync(older[i - 1], older[i]);
    renameSync(path, older[0]);
  }
  appendFileSync(path, line, { mode: 0o600 });
}
export function textContent(content) {
  if (typeof content === 'string') return content;
  return Array.isArray(content)
    ? content
        .filter(p => p.type === 'text' || p.type === 'input_text')
        .map(p => p.text ?? '')
        .join('\n')
    : '';
}
// Every native tool that starts, forks, messages, resumes or re-tasks a helper, per checked host version (exact, case-sensitive
// names). Messaging a helper can resume one that already finished, so it is delegation: allowed within the limit, refused once
// new delegation is. Stopping a helper is closing work. A tool that only loads other tools is a status read. Any other tool is
// ordinary task work.
//  claude 2.1.281: Agent (legacy Task), Workflow (alias RunWorkflow; orchestrates subagents), SendMessage, TeamCreate; TaskStop
//    (aliases KillShell, KillBash) stops a background task. 2.1.310 defers TaskStop, SendMessage and MCP tools (Hurry Up's status
//    among them) until ToolSearch loads them, also behind a custom ANTHROPIC_BASE_URL (since 2.1.304); ToolSearch does nothing
//    else, and each tool it loads is judged when it is called.
//  codex 0.147.0 and 0.157.0 (hook names after codexTool strips the namespace): multi_agents v1 spawn_agent, send_input, resume_agent,
//    close_agent; v2 spawn_agent, send_message, followup_task, interrupt_agent. wait/wait_agent/list_agents only read.
//  opencode 1.18.27: task (task_id resumes an earlier child session). opencode 2.0.29: subagent (sessionID continues an earlier
//    child session; background: true runs it in the background).
//  grok 1.0.45, 1.0.60, 1.0.70 and 1.0.106: spawn_subagent starts a helper, workflow runs a workflow of helpers, scheduler_create schedules
//    later turns (new work); kill_command_or_subagent stops a helper or command and scheduler_delete removes a schedule.
//    get_command_or_subagent_output, scheduler_list and monitor only read or watch.
//  antigravity 1.2.16, 1.3.6, 1.4.7 and 1.5.0: invoke_subagent starts helpers, send_message gives another agent more work, schedule sets
//    later turns; manage_subagents lists or kills helpers (closing work). define_subagent only defines one.
//  copilot (GitHub Copilot CLI docs / 1.0.125): task (Claude alias Agent/Task) starts subagents and write_agent sends follow-up
//    work to background/idle agents; read_agent and list_agents only read.
//  cursor (Cursor / Grok Build Agents Window docs): Task starts a subagent (subagentStart/subagentStop).
export const HOST_TOOLS = Object.freeze({
  claude: {
    delegate: ['Agent', 'Task', 'Workflow', 'RunWorkflow', 'SendMessage', 'TeamCreate'],
    close: ['TaskStop', 'KillShell', 'KillBash'],
    status: ['ToolSearch']
  },
  codex: {
    delegate: ['spawn_agent', 'send_input', 'send_message', 'followup_task', 'resume_agent'],
    close: ['close_agent', 'interrupt_agent']
  },
  opencode: { delegate: ['task', 'subagent'], close: [] },
  // Plain Pi cannot attach a helper. Refuse a third-party subagent tool under a limit.
  pi: { delegate: ['subagent'], close: [] },
  grok: { delegate: ['spawn_subagent', 'workflow', 'scheduler_create'], close: ['kill_command_or_subagent', 'scheduler_delete'] },
  antigravity: { delegate: ['invoke_subagent', 'send_message', 'schedule'], close: ['manage_subagents'] },
  copilot: { delegate: ['task', 'Agent', 'Task', 'write_agent'], close: [] },
  cursor: { delegate: ['Task'], close: [] }
});
// The question forms an agent can open, whose answer comes back as the tool's result: Claude Code's AskUserQuestion (the
// answers, by question, in tool_input.answers; also in tool_response. Claude Code 2.1.281 shows the form in every permission
// mode and replaces answers the agent wrote into its input with the user's; claude -p does not offer it) and Codex's
// request_user_input (tool_response: {"answers":{"<question id>":{"answers":["…"]}}}). While Hurry Up waits for the user's answer to its own question, opening
// one is not task work, and the user's answers (never the agent's questions) answer it (hooks.mjs).
export const QUESTION_TOOLS = Object.freeze({ claude: ['AskUserQuestion'], codex: ['request_user_input'] });
const ANSWER_TEXT = 16 * 1024;
export function formAnswers(host, input) {
  const parsed = value => {
    if (typeof value !== 'string') return value;
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  };
  const values =
    host === 'claude'
      ? ([input.tool_input?.answers, parsed(input.tool_response)?.answers].find(a => a && typeof a === 'object' && !Array.isArray(a)) ?? {})
      : host === 'codex'
        ? Object.values(parsed(input.tool_response)?.answers ?? {}).flatMap(a => (Array.isArray(a?.answers) ? a.answers : []))
        : [];
  const text = Object.values(values)
    .filter(v => typeof v === 'string' && v.trim())
    .map(v => v.trim())
    .join('\n');
  return text && text.length <= ANSWER_TEXT ? text : null;
}
// Whether the agent wrote answers into a question form's input itself (Claude Code's AskUserQuestion accepts them).
export const prefilled = input => {
  const a = input?.answers;
  return Boolean(a) && typeof a === 'object' && Object.keys(a).length > 0;
};
export const PREFILLED = "Hurry Up is waiting for the user's answer: ask with the answers left empty, so that only the user fills them in.";
export function operation(host, tool) {
  const known = HOST_TOOLS[host];
  check(known, 'host', 'Unknown host for tool classification.');
  const name = String(tool ?? '');
  return known.delegate.includes(name)
    ? 'delegate'
    : known.close.includes(name)
      ? 'close'
      : known.status?.includes(name)
        ? 'status'
        : 'task';
}
// A command handing work to another T3 thread runs outside the current request's limit.
export const toolWork = (host, tool, input) =>
  READ_TOOLS.includes(tool) || sessionCommand(tool, input)
    ? { work: 'status', billable: false }
    : (t3ShellWork(tool, input) ?? { work: operation(host, tool) });

// Prefer the host's failure flag or exit code to prose in the result. Only a bounded signature reaches the
// reducer, which stores its digest. A warning on stderr with a known successful exit isn't a failure.
export function outcomeOf(tool, result, failed = false, input = undefined) {
  if (typeof result === 'string' && result.trimStart().startsWith('{')) {
    try {
      result = JSON.parse(result);
    } catch {
      // A command can print arbitrary text.
    }
  }
  const output = typeof result === 'string' ? result : textContent(result?.content ?? result?.output ?? result?.stdout);
  const code =
    result?.exit_code ??
    result?.exitCode ??
    result?.metadata?.exit_code ??
    result?.metadata?.exit ??
    result?.details?.exitCode ??
    /^(?:Process exited with code|Exit code:)\s*(-?\d+)\b/im.exec(output)?.[1];
  const stderr = typeof result?.stderr === 'string' ? result.stderr.trim() : '';
  const error = result?.error;
  if (!(failed || result?.is_error || result?.isError || error || (code == null ? stderr : Number(code) !== 0))) {
    return {
      errorSignature: null,
      progressed:
        /^(?:edit|write|multiedit|notebookedit|apply_patch|write_file|edit_file|patch|replace_file_content|multi_replace_file_content|create|str_replace_editor)$/i.test(
          tool
        )
    };
  }
  const message = (typeof error === 'string' ? error : error?.message) || stderr || output || result?.message || '';
  const stable = stripVTControlCharacters(String(message).slice(0, 2048))
    .replace(/\b(?:\d{4}-\d\d-\d\d[T ])?\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:?\d\d)?/g, '<time>')
    .replace(/(?:[A-Za-z]:)?[\\/][^\s"'()]+/g, '<path>')
    .replace(/\b(?:line|column)\s+\d+|:\d+(?::\d+)?\b/gi, '#')
    .replace(/^Wall time: [\d.]+ seconds?$/gim, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
  const base = stable || `exit ${code ?? 'failed'}`;
  const inputPrefix = input !== undefined && input !== null ? `${hash(input).slice(0, 12)}:` : '';
  return { errorSignature: `${inputPrefix}${base}`, progressed: false };
}
// For global installs started in a repository subfolder, walk up to the repo root (.git) looking for .hurry-up.json.
function findProjectConfigDir(start) {
  if (typeof start !== 'string' || !isAbsolute(start)) return undefined;
  let dir = start;
  for (let i = 0; i < 32; i++) {
    if (existsSync(join(dir, '.hurry-up.json'))) return dir;
    if (existsSync(join(dir, '.git'))) return dir;
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return start;
}
// A broken or symlinked user/repo config file must never block ordinary prompts; fall back cleanly and note the problem on active limits.
export function safeUserConfig(projectDir) {
  const notes = [];
  let user = USER_DEFAULTS;
  try {
    user = loadUserConfig();
  } catch {
    notes.push(
      'ignored invalid user config (' + (process.env.HURRY_UP_CONFIG_HOME ? 'HURRY_UP_CONFIG_HOME' : '~/.hurry-up') + '/config.json)'
    );
  }
  if (!projectDir) return { config: user, note: notes.join('; ') || null };
  try {
    const merged = loadProjectConfig(projectDir, user);
    return { config: merged, note: notes.join('; ') || null };
  } catch {
    notes.push('ignored invalid project config (.hurry-up.json)');
    return { config: user, note: notes.join('; ') || null };
  }
}
// The version of the running host, read cheaply from the npm package that contains `start` (the host's script or binary):
// the nearest package.json whose name matches. null when it cannot be told (a compiled or relocated binary).
export function packageVersion(start, names) {
  try {
    let dir = dirname(realpathSync(start));
    for (let i = 0; i < 12; i++) {
      const path = join(dir, 'package.json');
      if (existsSync(path)) {
        const pkg = JSON.parse(readFileSync(path, 'utf8'));
        if (typeof pkg.version === 'string' && names.some(n => (typeof n === 'string' ? pkg.name === n : n.test(pkg.name ?? ''))))
          return pkg.version;
      }
      const up = dirname(dir);
      if (up === dir) break;
      dir = up;
    }
  } catch {
    /* Unknown. */
  }
  return null;
}
// An explicit invocation is what a host puts at the very start of the prompt when the user invokes the skill: a command
// ($hurry-up, /hurry-up, /skill:hurry-up) or Pi's expanded <skill name="hurry-up" ...> block. The same
// text anywhere else (a fenced example, a quoted document, an explanation) is quoted material, never an invocation.
export function explicitRequest(text) {
  return (
    typeof text === 'string' &&
    (/^\s*(?:\/(?:skill:)?|\$)(?:hurry-up|persist)\b/i.test(firstLine(text)) ||
      /^\s*<skill\s[^>]*name=["'](?:hurry-up|persist)["']/.test(firstLine(text)))
  );
}

// The driver of a hook or callback that can only hand text back to its own participant with its reply: steers are collected into
// `texts` (acknowledged once the reply is written out), nothing can be cancelled. `binding` is read when a delivery happens.
export const collectingDriver = (texts, binding, message = 'This hook cannot deliver to a different participant.') => ({
  transportAck: true,
  canSteer: agent => agent === binding().agent,
  canStop: () => false,
  stop: async () => ({ confirmed: false }),
  steer: async (agent, text) => {
    check(agent === binding().agent, 'steering', message);
    texts.push(text);
    return { queued: true };
  }
});
// One process 'exit' listener for every controller that asked for teardown at exit (a host can load several).
const exiting = new Set();
let exitHooked = false;
function onProcessExit(controller, label) {
  const entry = { controller, label };
  exiting.add(entry);
  if (!exitHooked) {
    exitHooked = true;
    process.once('exit', () => {
      for (const e of exiting) e.controller.teardownNow(e.label);
    });
  }
  return () => exiting.delete(entry);
}
const exited = pid => {
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return e.code === 'ESRCH';
  }
};
// Hooks find their CLI among their ancestors once, on demand. Plugins run in the CLI itself.
// A new hook driver only needs entries for the policies it uses.
const HOST_POLICY = {
  claude: { transcriptTurns: true, statusBinding: true, updatedInput: true },
  codex: { transcriptTurns: true, statusBinding: true },
  opencode: { inProcess: true, helpersShareProcess: true },
  pi: { inProcess: true },
  grok: {},
  antigravity: { helpersShareProcess: true },
  copilot: {},
  cursor: {}
};
// T3 can switch provider instances or advance the run while keeping the same native turn.
function sameT3Request(before, after) {
  return before?.run && after?.run && hash({ ...before, run: after.run, instance: after.instance }) === hash(after);
}
function commandIssue(binding, receipt) {
  const { commandIssue: issue, root } = receipt;
  return issue && !issue.finished && !receipt.closed && !binding.parent && binding.session === root.session && binding.turn === root.turn
    ? issue.message
    : null;
}
// The binding's public generation is its ingress snapshot. Keep a limit crossing
// local to the binding that caused it. A later lookup or an independent copy
// must not inherit permission to finish from another callback.
const controls = new WeakMap();
const generation = binding => controls.get(binding)?.generation ?? binding.controlGeneration;
function control(binding) {
  if (!controls.has(binding)) controls.set(binding, { generation: binding.controlGeneration });
  return controls.get(binding);
}
function carryControl(binding, result) {
  if (result.advancedControl !== undefined) control(binding).generation = result.advancedControl;
}
// Settlement and transcript replay take snapshots before awaiting. Only these
// explicit copies share the caller's control, retaining their own agent and epoch.
export function accountingCopy(owner, binding = owner) {
  const copy = { ...binding };
  controls.set(copy, control(owner));
  return copy;
}
// One cleanup can cover several independent runs. Within a run, the first
// participant to trigger a limit advances the remaining finishes in this pass.
export function cleanupBindings(root) {
  const runs = new Map();
  return binding => {
    if (root && root.runId === binding.runId) return accountingCopy(root, binding);
    const key = hash([binding.root, binding.runId, generation(binding)]);
    if (!runs.has(key)) runs.set(key, binding);
    return accountingCopy(runs.get(key), binding);
  };
}

export class Controller {
  constructor(configFile, { now, fetcher, observationLimit = OBSERVATION_LIMIT } = {}) {
    this.configFile = configFile;
    this.observationLimit = observationLimit;
    this.install = typeof configFile === 'object' ? configFile : JSON.parse(read(configFile));
    const c = this.install;
    check(
      c.version === 1 && c.installationId && c.runtimeDirectory && c.capabilities,
      'installation',
      'Hurry Up installation settings are invalid.'
    );
    this.runtime = new Runtime({ store: new Store(join(c.runtimeDirectory, 'turns')), ...(now ? { now } : {}) });
    this.bindings = new Store(join(c.runtimeDirectory, 'bindings'));
    this.policy = HOST_POLICY[c.host] ?? {};
    this.hostProcess = null;
    this.hostLookup = null;
    if (this.policy.inProcess) {
      const { boot, mono } = clock();
      this.hostProcess = { pid: process.pid, boot, mono };
    } else this.hostLookup = () => hostAncestor(c.host);
    try {
      this.checkedVersions = contract(c.host).versions;
    } catch {
      this.checkedVersions = [c.hostVersion];
    }
    // An untested host version or T3 Code build, named in a new request's announcement (noteHost, t3.mjs).
    this.hostNote = null;
    this.t3Note = null;
    this.fetcher = fetcher;
    this.queuedDeliveries = [];
    this.seenBindings = new Set();
    // Windows: the directories this process uses, checked in one PowerShell up front (each is still checked when used).
    verifyPrivateDirectories([
      c.directory,
      join(c.directory, 'load-lock'),
      c.runtimeDirectory,
      ...['turns', 'bindings', 'observation-lock', 'control-results'].map(name => join(c.runtimeDirectory, name))
    ]);
    privateDirectory(c.directory);
    // Most hooks run against the same installation. Only serialize replacements, rechecking after concurrent starts.
    const loaded = join(c.directory, 'loaded.json');
    const current = () => {
      try {
        const saved = JSON.parse(read(loaded));
        return saved?.version === 1 && saved.installationId === c.installationId && saved.payloadHash === c.payloadHash;
      } catch (error) {
        if (error instanceof SyntaxError || error.code === 'file-changed') return false;
        throw error;
      }
    };
    if (!current())
      locked(join(c.directory, 'load-lock'), () => {
        if (!current())
          write(
            loaded,
            JSON.stringify({ version: 1, installationId: c.installationId, payloadHash: c.payloadHash, at: new Date().toISOString() })
          );
      });
  }
  // Where the running host tells its version, a version this payload was not tested with still runs: Hurry Up checks what it
  // relies on where it uses it (a usage record it cannot read leaves the cost unknown), and a request that sets a limit says
  // the version is untested.
  noteHost(version) {
    this.hostNote =
      typeof version !== 'string' || !version || this.checkedVersions.includes(version)
        ? null
        : this.checkedVersions.length
          ? `${this.install.host} ${version.slice(0, 40)} (tested: ${this.checkedVersions.join(', ')})`
          : `${this.install.host} ${version.slice(0, 40)} (untested; docs-only contract)`;
    return this.hostNote;
  }
  // The version the running host's program prints, or null where that program is not found or does not answer within
  // VERSION_WAIT_MS (less where the hook has less time left). The answer is kept by the program file's identity, so each
  // installed build is asked once; a program that had the whole wait and gave no version is not asked again.
  runningVersion() {
    const executable = this.hostFound()?.executable;
    if (typeof executable !== 'string' || !isAbsolute(executable)) return null;
    // A package-manager CLI started as `node /.../bin/<cli>` reports the interpreter as its process executable; never run
    // `node --version` and mistake the runtime version for the host CLI's version.
    if (/^(?:node(?:js)?|bun|deno|python[\d.]*)(?:\.exe)?$/i.test(basename(executable))) return null;
    let file;
    try {
      file = statSync(executable);
    } catch {
      return null;
    }
    const key = { hostVersion: hash([this.install.host, executable, file.dev, file.ino, file.size, file.mtimeMs]) },
      kept = this.bindings.read(key);
    if (kept) return kept.version;
    const wait = timeLeft(VERSION_WAIT_MS);
    if (wait <= 0) return null;
    let version = null;
    try {
      version = discover(this.install.host, executable, process.env, wait).version;
    } catch {
      /* Not asked. */
    }
    if (version || wait === VERSION_WAIT_MS) this.bindings.transaction(key, () => ({ value: { version }, result: null }));
    return version;
  }
  // The T3 Code server that started this CLI, found once per process (t3.mjs): null outside T3 Code.
  t3() {
    if (this.t3Found === undefined) {
      if (this.hostLookup) this.hostFound();
      try {
        this.t3Found = t3Server(this.install.host, this.hostProcess?.pid ?? null);
      } catch {
        this.t3Found = { unknown: true };
      }
    }
    return this.t3Found;
  }
  // Inside T3 Code only hosts in T3_DRIVERS read their turns from T3's records. Any other CLI
  // there refuses a request that sets a limit.
  t3Issue() {
    return T3_DRIVERS[this.install.host] || !this.t3() ? null : T3_ISSUES.host(this.install.host);
  }
  runtimeFor(binding) {
    const owner = binding.owner ?? binding.root.installation;
    if (binding.owner !== undefined)
      check(installationId(binding.owner) && owner === binding.root.installation, 'owner', 'Invalid Hurry Up request owner.');
    if (owner === this.install.installationId) return this.runtime;
    const turns = ownerTurns(this.install.directory, { owner, root: binding.root });
    this.foreign ??= new Map();
    if (!this.foreign.has(owner)) {
      check(existsSync(turns), 'owner', 'Hurry Up cannot find the original request. Stop additional work.');
      this.foreign.set(owner, new Runtime({ store: new Store(privateDirectory(turns)), now: () => this.runtime.now() }));
    }
    return this.foreign.get(owner);
  }
  get t3Store() {
    const server = this.t3();
    // Only installed profiles share a private state home. Standalone embedded controllers have no sibling installations.
    if (!server?.stateDir || server.unknown || !installationId(this.install.installationId)) return this.bindings;
    // Match the server identity used by helper pointers and relay grants, including Windows short names.
    const state = canonicalPath(server.stateDir);
    if (this.routing?.state !== state || this.routing.source !== server.stateDir) {
      const directory = join(dirname(dirname(this.install.directory)), 't3', hash(state));
      const store = new Store(privateDirectory(directory));
      importLegacyRoutes(directory, server.stateDir);
      this.routing = { state, source: server.stateDir, store };
    }
    return this.routing.store;
  }
  route(key) {
    const store = this.t3Store;
    return resolveRoute(store, key) ?? (store === this.bindings ? null : this.bindings.read(key));
  }
  // The root participant is continuous across provider changes. The serving installation
  // distinguishes otherwise identical native sessions, event ids and transcript activities.
  serving(binding) {
    const owner = binding.root.installation;
    if (!installationId(owner)) return binding;
    const { serving: _previous, ...rest } = binding;
    return { ...rest, owner, ...(owner === this.install.installationId ? {} : { serving: this.install.installationId }) };
  }
  localAgent(agent) {
    const prefix = this.install.installationId + ':';
    return agent.startsWith(prefix) ? agent.slice(prefix.length) : agent;
  }
  activityFor(binding, activity) {
    if (!binding.serving) return activity;
    const prefix = binding.serving + ':';
    return activity.startsWith(prefix) ? activity : prefix + hash([binding.agent, activity]);
  }
  scopedEvent(binding, event) {
    if (!binding.serving) return event;
    return {
      ...event,
      id: 'foreign:' + hash([binding.serving, binding.agent, event.id]),
      ...(event.activity ? { activity: this.activityFor(binding, event.activity) } : {})
    };
  }
  // A T3 Code request's root binding, kept by its T3 thread and the run that started the request (t3.mjs): a delegated task
  // joins the request it was started in, even after its parent's session has moved on to another. It is also kept by the
  // run it ran last (t3Run). A run T3's records name as a request's start that Hurry Up ran for an earlier one (T3 restarted
  // it with the user's steer) is that earlier request.
  t3Root(thread, request, binding) {
    const key = { t3: String(thread), request: String(request) };
    return binding ? publishRoute(this.t3Store, thread, request, this.serving(binding)) : (this.route(key) ?? this.t3Run(thread, request));
  }
  // The root binding of the request T3 thread `thread`'s run `run` was last run for: T3 restarts a running run in another
  // native session when the user's steer changes its provider, keeping the run (t3.mjs).
  t3Run(thread, run) {
    return this.route({ t3: String(thread), run: String(run) });
  }
  // Whether T3 Code has since continued this root binding's request in another native session (t3.mjs): this session's late
  // hooks then neither end the request nor stand for its host process.
  replaced(binding) {
    const now = !binding.parent && binding.t3?.request ? this.t3Root(binding.t3.thread, binding.t3.request) : null;
    return Boolean(now) && (now.session !== binding.session || now.serving !== binding.serving) && hash(now.root) === hash(binding.root);
  }
  // Records `binding` for a T3 request no request holds yet, in one step; returns the binding that holds it.
  t3Claim(thread, request, binding) {
    binding = this.serving(binding);
    return publishRoute(this.t3Store, thread, request, binding, true);
  }
  // Whether the session's latest root request is under a limit or waits for the user's answer to one.
  limiting(session) {
    const binding = this.lookup(session);
    if (!binding || binding.parent) return false;
    const receipt = this.runtimeFor(binding).receipt(binding.root);
    return (limited(receipt) && !receipt.hostIssue) || receipt.closed?.reason === 'clarification-cap';
  }
  key(session, turn) {
    return { session: nativeId(session), ...(turn !== undefined ? { turn: nativeId(turn) } : {}) };
  }
  lookup(session, turn) {
    return nativeBinding(this, session, turn);
  }
  // Records the current host process for this participant (a resumed session may run in a new process).
  // The CLI process that runs this hook ({ pid, executable }), found once per hook process; null when not known.
  hostFound() {
    if (this.hostLookup) {
      const found = this.hostLookup();
      this.hostLookup = null;
      this.found = found;
      if (found)
        this.hostProcess = (({ boot, mono }) => ({ pid: found.pid, boot, mono, ...(found.started ? { started: found.started } : {}) }))(
          clock()
        );
    }
    return this.found ?? null;
  }
  // The native command parent is also known on hosts without CLI discovery.
  // It can corroborate a session exit, but cannot prove host liveness for removal.
  commandOrigin(pid = this.commandPid, legacy = false, platform = process.platform) {
    if (!Number.isSafeInteger(pid) || pid <= 1) return null;
    const started = platform === 'linux' ? processRow(pid)?.started : null;
    const { boot } = this.runtime.now();
    // Windows hooks estimate boot time independently. Keep it comparable across small clock steps.
    return platform === 'win32' && !legacy ? { boot, parent: hash([pid, started]) } : hash([boot, pid, started]);
  }
  ownsExit(binding, turn) {
    if (turn != null && String(turn) !== binding.turn) return false;
    const current = this.lookup(binding.session);
    if (!current || current.runId !== binding.runId || current.epoch !== binding.epoch || current.turn !== binding.turn) return false;
    if (this.local?.size) {
      const local = this.local.get(hash([binding.root, binding.agent]));
      if (!local || local.epoch !== binding.epoch || local.turn !== binding.turn) return false;
    }
    const recorded = this.runtimeFor(binding).hostOf(binding.root, binding.agent);
    if (this.hostLookup) this.hostFound();
    if (!recorded) {
      if (turn != null || this.local?.size) return true;
      const record = this.bindings.read(this.key(binding.session));
      if (record?.origin) {
        const legacy = typeof record.origin === 'string';
        const origin = this.commandOrigin(this.commandPid ?? process.pid, legacy);
        if (!origin) return false;
        return legacy ? record.origin === origin : origin.parent === record.origin.parent && sameBoot(record.origin.boot, origin.boot);
      }
      return !this.hostProcess && !record?.reused;
    }
    return (
      this.hostProcess?.pid === recorded.pid &&
      this.hostProcess.boot === recorded.boot &&
      (!recorded.started || recorded.started === this.hostProcess.started)
    );
  }
  seenHost(binding) {
    (this.local ??= new Map()).set(hash([binding.root, binding.agent]), binding);
    // Looked up again when the recorded process exited: the CLI was restarted and this session resumed in a new one.
    const recorded = this.hostLookup && this.runtimeFor(binding).hostOf(binding.root, binding.agent);
    if (this.hostLookup && (binding.t3 || !recorded || exited(recorded.pid))) this.hostFound();
    if (this.hostProcess)
      try {
        this.runtimeFor(binding).recordHost(binding.root, binding.agent, this.hostProcess, binding);
      } catch {
        /* No receipt: nothing to protect. */
      }
  }
  // Every participant this process has driven that is still active when the host goes away (the process exits, or the host
  // disposes this integration) cannot continue: its in-flight requests settle synchronously and it finishes, deepest helpers
  // first. Synchronous, never throws, and a no-op once the installation's runtime directory is gone.
  teardownNow(label = 'teardown') {
    try {
      if (!existsSync(this.install.runtimeDirectory)) return;
      const depth = b => {
        try {
          return participantDepth(this.runtimeFor(b).read(b.root)?.people ?? {}, b.agent);
        } catch {
          return 0; /* Unreadable root. */
        }
      };
      const open = [...(this.local?.values() ?? [])]
        .filter(b => this.active(b))
        .map(cleanupBindings())
        .sort((a, b) => depth(b) - depth(a));
      for (const binding of open)
        try {
          const identity = hash([label, binding.agent, binding.turn]);
          this.settleInflightNow(binding, identity);
          this.finish(binding, identity);
        } catch {
          /* Teardown never throws into the host. */
        }
    } catch {
      /* Teardown never throws into the host. */
    }
  }
  // Runs teardownNow when this process exits; returns a function that cancels it (for a normal, already torn-down disposal).
  finishAtExit(label = 'process-exit') {
    return onProcessExit(this, label);
  }
  hasTurn(session, turn) {
    return Boolean(this.bindings.read(this.key(session))?.turns?.[hash(String(turn))] ?? this.bindings.read(this.key(session, turn)));
  }
  aliasTurn(session, turn, binding) {
    return this.bindings.transaction(this.key(session, turn), old => {
      check(!old || hash(old.root) === hash(binding.root), 'binding', 'A native session/turn was attached to a different root.');
      return { value: old ?? binding, result: old ?? binding };
    });
  }
  setBinding(session, turn, value, commit) {
    check(
      value.session === String(session) && value.turn === String(turn),
      'binding',
      'A native session/turn was attached to a different root.'
    );
    if (value.t3 || value.owner) value = this.serving(value);
    value = admit(this, value, commit);
    this.seenBindings.add(hash(value));
    if (!value.parent || value.t3 || this.policy.helpersShareProcess) this.seenHost(value);
    return value;
  }
  observe(kind, binding, details = {}) {
    const c = this.install,
      directory = c.runtimeDirectory;
    try {
      privateDirectory(directory);
      const line =
        JSON.stringify({
          version: 1,
          source: 'product',
          installationId: c.installationId,
          payloadHash: c.payloadHash,
          host: c.host,
          hostVersion: c.hostVersion,
          productBuildHash: c.productBuildHash ?? null,
          productConfigHash: c.productConfigHash ?? null,
          at: Date.now(),
          kind,
          root: hash(binding.root),
          participant: hash(binding.agent),
          ...details
        }) + '\n';
      locked(join(directory, 'observation-lock'), () => appendObservation(directory, line, this.observationLimit));
    } catch (error) {
      // Diagnostics never break enforcement. The failure is recorded (best effort) so status can report it.
      try {
        privateDirectory(directory);
        const path = join(directory, DIAGNOSTICS),
          old = read(path);
        write(
          path,
          JSON.stringify({
            version: 1,
            at: Date.now(),
            code: typeof error?.code === 'string' ? error.code.slice(0, 64) : 'failure',
            count: ((old && JSON.parse(old).count) || 0) + 1
          }),
          old
        );
      } catch {
        /* Nothing more to do. */
      }
    }
  }
  observationSnapshot(binding, result = {}) {
    return snapshotFacts(this.runtimeFor(binding).receipt(binding.root), binding, result);
  }
  continuation(binding, reason, identity, before = null, after = this.observationSnapshot(binding)) {
    check(
      [
        'binding-restored',
        'root-redelivery',
        'root-steer',
        'child-input',
        'helper-resumed',
        'clarification-received',
        'clarification-committed',
        'native-step-without-user',
        'native-session-start'
      ].includes(reason),
      'observation',
      'Unknown continuation observation.'
    );
    this.observe('continuation', binding, {
      eventId: `continuation:${hash([reason, binding.session, binding.turn, identity])}`,
      reason,
      identityHash: hash(identity),
      nativeSessionHash: hash(binding.session),
      nativeTurnHash: hash(binding.turn),
      authorizedRevision: reason.startsWith('clarification-'),
      before,
      ...after
    });
  }
  // The deterministic reading decided at receipt (or at a clarifying user turn): no model decision, no pending state.
  activation(binding, receipt, { duplicate = false, path } = {}) {
    this.observe('activation', binding, {
      eventId: `activation:${hash([receipt.binding, receipt.digest])}`,
      decisionHash: receipt.digest,
      decisionKind: !receipt.state ? 'inactive' : receipt.awaiting ? 'clarify' : 'budget',
      reading: 'deterministic',
      grammar: receipt.grammar,
      status: receipt.reading.status,
      questionClasses: receipt.reading.questions.map(q => q.class),
      clarifications: receipt.clarifications.length,
      committedAt: receipt.revisions?.at(-1)?.received.wall ?? receipt.clarifications.at(-1)?.received.wall ?? receipt.received.wall,
      duplicate,
      activationPath: path ?? (receipt.explicit ? 'explicit' : 'automatic'),
      active: Boolean(receipt.state),
      ...constraintFacts(receipt.state),
      ...snapshotFacts(receipt, binding)
    });
  }
  // options.revive: false where the integration decides a helper's revival itself (a Codex helper's turn, codex-lifecycle.mjs).
  receive(session, turn, prompt, options = {}) {
    // A T3 binding accepts revisions only from a verified user message, even if a later lookup lost the server.
    const human = binding => !options.issue && !options.relayOnly && options.userInput !== false && (!binding.t3 || Boolean(options.t3));
    let attached = this.lookup(session, turn);
    if (attached) checkContinuation(this.runtimeFor(attached).receipt(attached.root));
    if (attached?.parent) {
      this.continuation(attached, 'child-input', String(turn));
      if (options.revive !== false) attached = this.revive(attached, ['child-input', String(turn)]) || attached;
      return attached;
    }
    const previous = options.from !== undefined ? options.from : this.lookup(session);
    const target = attached ?? previous;
    // Only native root prompts can carry SET/EXTEND. Tool answers, including
    // prefilled question forms, never enter this path. T3 verifies the message
    // separately and supplies an identity stable across runs and CLI sessions.
    if (target && !target.parent && this.revisionTarget(target, prompt)) {
      if (!human(target) || (target.t3 && (!options.reply || target.t3.thread !== options.t3.thread)))
        return attached ?? this.continueRoot(session, turn, target);
      if (attached && (!options.steer || hash(this.lookup(session)) !== hash(attached) || this.replaced(attached))) return attached;
      const identity = options.reply ?? (attached ? `steer:${hash([String(turn), hash(prompt)])}` : String(turn));
      if (attached && !options.reply && attached.captureHash === hash(prompt)) return attached;
      const runtime = this.runtimeFor(target);
      const receipt = runtime.revise(this.serving(target), nativeId(identity), prompt, this.install.capabilities);
      const binding = attached
        ? this.refreshT3(attached, options.t3)
        : this.continueRoot(session, turn, target, options.t3 ?? null, { capture: hash(prompt) });
      if (!receipt.duplicate) {
        const revision = receipt.revisions.at(-1);
        options.onRevision?.(revision);
        if (!revision.reason) this.activation(binding, receipt);
      }
      return binding;
    }
    if (attached) {
      // options.steer: the host delivers what the user types while a request runs under that request's turn identity (Claude
      // Code, Codex). It is more input to that request, never a new one.
      const steer = attached.captureHash && attached.captureHash !== hash(prompt);
      check(!steer || options.steer, 'root-conflict', 'The host reused a user-turn identity for different input.');
      if (human(attached) && options.t3?.run && hash(this.lookup(session)) === hash(attached))
        attached = this.refreshT3(attached, options.t3);
      // While Hurry Up waits for the user's answer, what the user types into the running turn is that answer. options.reply:
      // the identity of the user's message, where the host records one (T3 Code), so that it answers once however delivered.
      if (steer && human(attached) && this.answer(attached, options.reply ?? `steer:${hash([String(turn), hash(prompt)])}`, prompt))
        return attached;
      this.continuation(attached, steer ? 'root-steer' : 'root-redelivery', steer ? [String(turn), hash(prompt)] : String(turn));
      return attached;
    }
    // options.from: the request a reply in another native session is for (T3 Code may run the thread in a new one, t3.mjs);
    // null when the thread's request before this message is none Hurry Up holds (a run on a CLI it does not check).
    // The next root user turn answers the outstanding question: read(reply) first, then the original with the reply. A reply the
    // request already took (options.reply), delivered again in another turn, stays with it, even once the request is closed.
    if (
      previous &&
      !previous.parent &&
      human(previous) &&
      (this.question(previous) ||
        canWithdraw(this.runtimeFor(previous).receipt(previous.root), prompt) ||
        (options.reply !== undefined && this.answered(previous, options.reply)))
    ) {
      // A reply known by the host's message id is recorded by that id, not by the turn whose usage is read for it.
      if (options.reply !== undefined) this.keepTurn(this.serving(previous), turn);
      const before = this.observationSnapshot(previous),
        receipt = this.runtimeFor(previous).clarify(previous.root, nativeId(options.reply ?? turn), prompt);
      // Delivered again in a turn of its own, a reply the request took continues it, under the same limit.
      if (receipt.duplicate && previous.turn !== String(turn))
        return this.continueRoot(session, turn, previous, options.t3 ?? null, { capture: hash(prompt) });
      const binding = this.setBinding(session, turn, {
        ...previous,
        epoch: receipt.state?.people[previous.agent]?.epoch ?? previous.epoch,
        session: String(session),
        turn: String(turn),
        captureHash: hash(prompt),
        ...(options.t3 ? { t3: options.t3 } : {})
      });
      if (receipt.duplicate) return binding;
      // A withdrawal or the final unanswered clarification stays with the request it closed.
      if (receipt.closed) {
        this.observe('finish', binding, {
          eventId: `finish:${receipt.closed.reason}:${hash(String(turn))}`,
          ...this.observationSnapshot(binding)
        });
        return binding;
      }
      this.observe('capture', binding, {
        requestHash: hash(prompt),
        receivedAt: receipt.received.wall,
        status: receipt.reading.status,
        clarification: true
      });
      this.continuation(binding, 'clarification-received', String(turn), before);
      this.activation(binding, receipt, { path: receipt.explicit ? 'explicit' : 'automatic' });
      if (!receipt.awaiting) this.continuation(binding, 'clarification-committed', String(turn), before);
      return binding;
    }
    const root = {
      installation: this.install.installationId,
      host: this.install.host,
      session: nativeId(session),
      turn: nativeId(turn),
      agent: nativeId(session)
    };
    const explicit = options.explicit ?? explicitRequest(prompt);
    // Read once per new root, including in long-lived plugin processes. Replies and retries use the pinned receipt.
    const pinnedProject = this.install.projectDir ?? this.install.project;
    const projectDir = typeof pinnedProject === 'string' && isAbsolute(pinnedProject) ? pinnedProject : findProjectConfigDir(options.cwd);
    const { config: userConfig, note: configNote } = safeUserConfig(projectDir);
    // Keep accounting for a possible later verified steer without giving the
    // agent a session command, automatic activation, or human clarification authority.
    const armableInput = options.userInput !== false || options.relayOnly;
    const disabled = armableInput && isPathDisabled([options.cwd, projectDir], userConfig.disabledPaths);
    const armable = Boolean(armableInput && !disabled);
    const enabled =
      armable && !options.relayOnly && (this.install.activation !== 'explicit' || explicit || userConfig.defaultCap?.alwaysOn === true);
    const issue = options.issue ?? this.t3Issue();
    const t3 = issue ? null : options.t3;
    let receipt;
    const binding = this.setBinding(
      session,
      turn,
      {
        root,
        agent: root.agent,
        session: String(session),
        turn: String(turn),
        parent: null,
        captureHash: hash(prompt),
        ...(t3 ? { t3 } : {})
      },
      () => {
        receipt = this.runtime.prepare(root, prompt, {
          explicit,
          armable,
          relayOnly: options.relayOnly,
          enabled,
          config: { ...this.install.config, ...toCoreOptions(userConfig) },
          defaultCap: userConfig.defaultCap,
          received: options.received,
          capabilities: this.install.capabilities,
          hostIssue: issue,
          configNote,
          // Older status consumers also read a lone project warning through hostNote.
          hostNote:
            [this.hostNote, this.t3Note].filter(Boolean).join(' or ') ||
            (configNote?.startsWith('ignored invalid project') ? configNote : null),
          ...(disabled
            ? {
                disabledReason:
                  'Hurry Up is disabled here by disabledPaths in your personal settings. Use a verified session outside the excluded paths.',
                activationRequested: explicit || invocation(prompt)
              }
            : {})
        });
      }
    );
    this.observe('capture', binding, {
      requestHash: receipt.promptHash,
      receivedAt: receipt.received.wall,
      status: receipt.reading.status
    });
    this.activation(binding, receipt, { path: enabled ? (explicit ? 'explicit' : 'automatic') : 'disabled' });
    return binding;
  }
  revisionTarget(binding, prompt) {
    return (
      ['claude', 'codex', 'antigravity'].includes(this.install.host) &&
      Boolean(revisionCommand(prompt)) &&
      canRevise(this.runtimeFor(binding).receipt(binding.root))
    );
  }
  // options.t3: a T3 Code delegated task (its own CLI process, t3.mjs). A native child is written in the native session its
  // parent runs: the parent's own when it has one (a root, or a T3 Code delegated task), else the one its parent is written in.
  // When that is not the request's first session (T3 Code may continue a request in a new one, and runs each delegated task in
  // its own), it is the child's parentSession.
  attach(parent, childSession, childTurn = 'attached', options = {}) {
    check(parent && this.install.capabilities.children, 'parentage', 'This integration cannot establish direct child control.');
    const owner = options.t3 ? null : !parent.parent || parent.t3 ? parent.session : (parent.parentSession ?? parent.root.session);
    const before = this.observationSnapshot(parent),
      moved = owner !== null && owner !== parent.root.session;
    const session = nativeId(childSession),
      foreign = parent.root.installation !== this.install.installationId,
      agent = foreign ? id(this.install.installationId + ':' + session) : session,
      binding = {
        root: parent.root,
        agent,
        session,
        ...(foreign ? { owner: parent.root.installation, serving: this.install.installationId } : {}),
        turn: String(childTurn),
        parent: parent.agent,
        ...(options.t3 ? { t3: options.t3 } : {}),
        ...(moved ? { parentSession: owner } : {})
      };
    let result;
    let attached = this.setBinding(childSession, childTurn, binding, () => {
      result = this.runtimeFor(parent).event(parent.root, {
        id: `attach:${hash([parent.agent, agent])}`,
        type: 'attach',
        agent: parent.agent,
        parent: parent.agent,
        child: agent,
        observed: true
      });
      check(!result.error && !result.stale, 'parentage', 'This child cannot share the root limits. Stop additional work.');
    });
    if (result.duplicate === true)
      attached = this.revive(attached, ['attach', String(childTurn)], { verified: Boolean(options.t3?.thread) }) || attached;
    this.observe('attach', binding, {
      eventId: `attach:${hash([parent.agent, agent])}`,
      parent: hash(parent.agent),
      duplicate: result.duplicate === true,
      childSessionHash: hash(agent),
      childTurnHash: hash(String(childTurn)),
      inherited: before,
      observedAfterTrigger: result.state?.triggered === true,
      ...this.observationSnapshot(binding, result)
    });
    return attached;
  }
  require(session, turn) {
    const binding = this.lookup(session, turn);
    check(binding, 'not-loaded', 'Hurry Up did not observe this original root request. Stop task work and verify integration loading.');
    if (!this.seenBindings.has(hash(binding))) {
      this.continuation(binding, 'binding-restored', [String(session), turn === undefined ? null : String(turn)]);
      this.seenBindings.add(hash(binding));
    }
    return binding;
  }
  // The announcement: guidance delivered with the user's request. MCP hosts need the binding to call hurryup_status.
  guidance(binding) {
    return this.runtimeFor(binding).guidance(binding.root, {
      capabilities: this.install.capabilities,
      cliOnly: this.install.mcp === false && !this.policy.inProcess,
      statusBinding: this.policy.statusBinding === true,
      child: Boolean(binding.parent)
    });
  }
  // A model is remembered for the CLI process that read it (modelProcess).
  rememberModel(binding, model) {
    const value = { ...model, process: this.modelProcess() };
    return this.bindings.transaction({ model: binding.session }, () => ({ value, result: value }));
  }
  // The CLI process a native session's model is remembered for, inside T3 Code (null elsewhere): T3 may run a session again in
  // a new process of the CLI, started with another model.
  modelProcess() {
    const t3 = this.t3();
    return t3 && !t3.unknown ? hash([this.hostProcess?.pid ?? null, this.hostProcess?.boot ?? null, t3.args ?? null]) : null;
  }
  // The model remembered for this native session's CLI process. A helper not yet seen by a model hook prices its estimates with
  // the model remembered for the native session it is written in (parentSession, else its root's) in this process.
  selectedModel(binding) {
    const process = this.modelProcess(),
      current = model => (model && (model.process ?? null) === process ? model : null);
    const { process: _, ...model } =
      current(this.bindings.read({ model: binding.session })) ??
      (binding.parent && !binding.t3 ? current(this.bindings.read({ model: binding.parentSession ?? binding.root.session })) : null) ??
      {};
    return model;
  }
  sequence(key) {
    return this.bindings.transaction({ sequence: key }, old => ({ value: (old ?? 0) + 1, result: (old ?? 0) + 1 }));
  }
  async price(provider, model, failure) {
    if (!provider || !model || !this.install.capabilities.usage) return null;
    // Provider aliases are never guessed. An optional installation mapping must
    // name the exact native route/model pair and exact models.dev pair. --price-as names the one models.dev provider whose
    // prices the user says their gateway charges: used only when models.dev does not list the CLI's own provider/model at
    // all (one listed at $0 or with an unusable price stays refused).
    const mapped = this.install.pricingMap?.[`${provider}/${model}`];
    const actualProvider = mapped?.provider ?? provider,
      actualModel = mapped?.model ?? model;
    let reason = 'catalog';
    try {
      const path = join(this.install.directory, 'pricing.json'),
        raw = read(path);
      let cached = raw ? JSON.parse(raw) : null;
      if (!cached || Date.now() - cached.at > 86400000 || cached.at > Date.now()) {
        // Inside a hook, only the time left before its deadline (no price is the same as a failed download).
        const timeoutMs = timeLeft(8400) - 400;
        check(timeoutMs > 0, 'deadline', 'No time left to download prices.');
        const data = await catalog({ ...(this.fetcher ? { fetcher: this.fetcher } : {}), timeoutMs });
        cached = { at: Date.now(), data };
        write(path, JSON.stringify(cached));
      }
      const at = new Date(cached.at).toISOString();
      reason = mapped || Object.hasOwn(cached.data?.[actualProvider]?.models ?? {}, actualModel) ? 'invalid' : 'missing';
      if (mapped || !this.install.priceAs) return snapshot(cached.data, actualProvider, actualModel, at, { mapped: Boolean(mapped) });
      const listed = Object.hasOwn(cached.data?.[provider]?.models ?? {}, model);
      return snapshot(cached.data, listed ? provider : this.install.priceAs, model, at);
    } catch (error) {
      failure?.(error.code === 'pricing-zero' ? 'zero' : reason);
      return null;
    }
  }
  async selectedPrice(binding, provider, model) {
    return this.price(provider, model, reason => {
      if (binding.parent) return;
      const state = this.runtimeFor(binding).read(binding.root);
      if (state && !state.price && state.pricingFailure !== reason)
        this.event(binding, {
          type: 'pricing-failure',
          id: 'price-failure:' + hash([binding.agent, reason, Object.keys(state.events).length]),
          reason
        });
    });
  }
  // A product-tool call with no effect: hurryup_control always (deprecated; Hurry Up reads limits itself), and the status tool
  // on a root without a budget. Adapters answer it with this text and record no stored result, observation or effect.
  inactiveTool(binding, tool = CONTROL_NAME) {
    if (tool === CONTROL_NAME) return CONTROL_DEPRECATED;
    const receipt = this.runtimeFor(binding).receipt(binding.root);
    if (receipt.closed?.reason === 'clarification-cap') return closedText(receipt, this.install.capabilities);
    return limited(receipt) ? null : INACTIVE_TOOL_TEXT;
  }
  status(binding, result, tool = STATUS_NAME) {
    const receipt = this.runtimeFor(binding).receipt(binding.root);
    if (receipt.closed?.reason === 'clarification-cap') return closedText(receipt, this.install.capabilities);
    if (!limited(receipt)) return INACTIVE_TOOL_TEXT;
    // This is a detached read. Both displays use the same instant, without advancing the receipt.
    const state = receipt.state;
    if (Object.values(state.people).some(p => p.active))
      try {
        tick(state, this.runtimeFor(binding).now());
      } catch {
        // As in Runtime.summary, use the last recorded time on a clock change.
      }
    const summary = formatClock(state);
    return tool === CLOCK_NAME ? summary : `${summary}\n${report(state, result)}`;
  }
  async armPrices(receipt, intent, model) {
    const prices = new Map();
    let pricingFailure;
    if (receipt.baseline && intent.limits.cost !== undefined) {
      for (const item of [model, ...Object.values(receipt.baseline.ledger).map(e => e.observation)]) {
        if (!item?.provider || !item.model) continue;
        const key = hash([item.provider, item.model]);
        if (!prices.has(key))
          prices.set(
            key,
            await this.price(item.provider, item.model, reason => {
              pricingFailure ??= reason;
            })
          );
      }
    }
    return { prices, pricingFailure };
  }
  async armRelay(binding, turn) {
    if (!turn?.relay || binding.parent || binding.t3?.run !== turn.t3.run) return;
    const runtime = this.runtimeFor(binding),
      receipt = runtime.receipt(binding.root);
    if (!receipt.baseline || !this.tracking(binding, receipt)) return;
    const intent = relayReading(turn.relay, receipt);
    const priceable = this.install.capabilities.usage && !binding.serving && !receipt.foreignTurns;
    const armed = runtime.arm(binding, [], {
      relay: turn.relay,
      relayUsage: this.install.capabilities.usage,
      current: () => hash(this.lookup(binding.session)) === hash(binding) && !this.replaced(binding),
      ...(priceable ? await this.armPrices(receipt, intent) : {})
    });
    if (!armed.duplicate) this.activation(binding, armed.receipt, { path: 'arm' });
  }
  // A hook owns the transition. The CLI can only collect the answer for that host's shell.
  async command(
    binding,
    tool,
    input,
    { cwd, preview = false, model, afterArm, driver, expectation, inputChars, tracked = true, turn } = {}
  ) {
    if (!shellTool(tool)) return null;
    const argv = sessionCommand(tool, input, this.install.launcherIdentity);
    if (preview) return argv ? { preview: true } : null;
    const receipt = argv && this.runtimeFor(binding).receipt(binding.root);
    const current = () => hash(this.lookup(binding.session)) === hash(binding) && !this.replaced(binding);
    if (argv?.[0] === 'arm' && receipt.disabledReason && current()) check(false, 'command-host', receipt.disabledReason);
    const issue = receipt && commandIssue(binding, receipt);
    if (issue && (!turn || turn === binding.turn) && current()) {
      const note =
        receipt.hostNote && receipt.hostNote !== receipt.configNote ? `Hurry Up has not been tested with ${receipt.hostNote}. ` : '';
      check(false, 'command-host', `${note}This request could not be verified. ${issue}`);
    }
    if (!tracked) return null;
    const writable = this.policy.inProcess || this.policy.updatedInput;
    this.hostFound();
    const pid = this.hostProcess?.pid ?? this.commandPid ?? process.pid;
    if (!argv) {
      if (!writable) checkShellOwner(pid, binding);
      return null;
    }
    check(
      current() && !receipt.closed && (receipt.baseline ?? receipt.state)?.people[binding.agent]?.active,
      'command-root',
      'Only the current verified request can run this command.'
    );
    const directory = resolve(cwd ?? process.cwd(), input?.workdir ?? input?.cwd ?? input?.Cwd ?? '');
    const reserve = () => {
      const publish = prepareCommand(pid, directory, argv, this.install.runtimeDirectory, binding, receipt, {
        input: writable ? input : null,
        routes: binding.t3 ? this.t3Store.directory : undefined,
        script: toolCommand(tool, input),
        thread: this.found && this.install.host === 'codex' ? binding.session : undefined
      });
      return text => {
        publish(text);
        if (!this.policy.inProcess) return;
        // These hosts return the amended command in their post hook. Keep only
        // digests of grants issued by this controller, scoped to this participant.
        const issued = (this.issuedCommands ??= new Set());
        if (issued.size >= 256) issued.delete(issued.values().next().value);
        issued.add(hash([binding, toolCommand(tool, input)]));
      };
    };
    let text, publish;
    if (argv[0] === 'arm') {
      check(
        !binding.parent && binding.agent === binding.root.agent,
        'arm-root',
        'Helpers inherit the root limit and cannot arm a request.'
      );
      const args = argv.slice(1);
      const intent = armIntent(args, { mode: receipt.config.mode });
      if (binding.serving)
        check(intent.limits.cost === undefined || this.install.capabilities.usage, 'spend', 'This provider cannot track spend.');
      const armed = this.runtimeFor(binding).arm(binding, args, {
        current,
        ...(await this.armPrices(receipt, intent, model)),
        model,
        expectation: expectation && this.activityFor(binding, expectation),
        beforeCommit: () => {
          publish = reserve();
        }
      });
      if (!armed.duplicate) {
        if (afterArm) await afterArm();
        if (this.policy.inProcess && intent.limits.cost !== undefined) {
          // OpenCode can execute tools before publishing the step's usage. Price its visible input
          // now. The step's final report replaces this observation under the same activity id.
          for (const [activity, agent] of Object.entries(this.runtimeFor(binding).read(binding.root).inflight)) {
            if (agent !== binding.agent) continue;
            const chars = typeof inputChars === 'function' ? inputChars(activity) : inputChars;
            await this.approximate(binding, {
              activity,
              inputChars: chars ?? receipt.promptLength,
              outputChars: JSON.stringify(input).length
            });
          }
        }
        this.activation(binding, this.runtimeFor(binding).receipt(binding.root), { path: 'arm' });
      }
      if (armed.duplicate) {
        text = [this.guidance(binding), this.status(binding, undefined, CLOCK_NAME)].filter(Boolean).join('\n');
        publish(text);
        return { text };
      }
      const result = await this.boundary(
        binding,
        { id: 'arm:' + this.sequence(['arm', binding.root]), work: 'status', billable: false, remind: false },
        driver ?? collectingDriver([], () => binding)
      );
      check(!result.error, 'arm', 'Hurry Up could not verify the armed request.');
      const state = this.runtimeFor(binding).read(binding.root);
      const warning =
        result.problems?.length || state.triggered ? reminder(state, state.people[binding.agent], values(state), result.problems) : '';
      text = [this.guidance(binding), this.status(binding, undefined, CLOCK_NAME), warning].filter(Boolean).join('\n');
    } else text = this.status(binding, undefined, argv[0] === 'clock' ? CLOCK_NAME : STATUS_NAME);
    (publish ?? reserve())(text);
    return { text };
  }
  tracking(binding, receipt = this.runtimeFor(binding).receipt(binding.root)) {
    return Boolean((receipt.state ?? receipt.baseline)?.people[binding.agent]?.active);
  }
  // An inactive refusal has no active participant, but the root's Stop must still retire its command diagnostic.
  openTurn(binding) {
    const receipt = this.runtimeFor(binding).receipt(binding.root);
    return this.tracking(binding, receipt) || Boolean(commandIssue(binding, receipt));
  }
  authorizeStatus(binding, tool, args) {
    check(
      READ_TOOLS.includes(tool) &&
        args?.binding === this.runtimeFor(binding).receipt(binding.root).binding &&
        Object.keys(args).length === 1,
      'control-binding',
      'This status request belongs to a different root.'
    );
    const text = this.status(binding, undefined, tool);
    new Store(join(this.install.runtimeDirectory, 'control-results')).transaction({ binding: args.binding, tool }, () => ({
      value: { inputHash: hash(args), text, at: Date.now() },
      result: null
    }));
    return text;
  }
  // A cost-limited root whose price is still missing is priced from the host's selected model before its first gated request.
  // model: the selected model, or a function giving it, asked only while this participant's price or the model of this native
  // session's CLI process is still missing (a participant T3 Code continues in a new native session keeps its price; a session
  // it runs in a new CLI process uses only a model remembered in that process, never the one the earlier process ran).
  // named: the model the hook names (transcript.mjs namedModel), which may change within one CLI process. A remembered model of
  // another name is replaced by it, or forgotten when it has no price (estimates are then unknown).
  async select(binding, model = this.selectedModel(binding), named) {
    const receipt = this.runtimeFor(binding).receipt(binding.root),
      state = limited(receipt) ? receipt.state : null;
    if (!state || state.intent.limits.cost === undefined) return null;
    const process = this.modelProcess(),
      remembered = this.bindings.read({ model: binding.session });
    const current = Boolean(remembered?.model) && (remembered.process ?? null) === process,
      renamed = current && named !== undefined && remembered.model !== named;
    const priced = state.prices?.[binding.agent],
      known = current && !renamed;
    if (priced && known) return null;
    if (typeof model === 'function') model = model();
    const price =
      model?.provider && model?.model && (named === undefined || model.model === named)
        ? await this.selectedPrice(binding, model.provider, model.model)
        : null;
    if (!price) {
      if (renamed) this.rememberModel(binding, {});
      return null;
    }
    // The same selected model prices estimates for requests whose native usage has not been written yet.
    if (!known) this.rememberModel(binding, { provider: model.provider, model: model.model });
    return priced ? null : this.event(binding, { id: `model:${hash([binding.agent, price])}`, type: 'model', price });
  }
  event(binding, event) {
    event = this.scopedEvent(binding, event);
    const result = this.runtimeFor(binding).event(binding.root, {
      runId: binding.runId,
      epoch: binding.epoch,
      controlGeneration: generation(binding),
      ...event,
      agent: binding.agent
    });
    carryControl(binding, result);
    if (['expect', 'usage', 'attempt-end'].includes(event.type))
      this.observe('accounting', binding, activityFacts(this.runtimeFor(binding).receipt(binding.root), binding, event, result));
    return result;
  }
  async dispatchEvent(binding, event, driver) {
    binding = { ...binding, controlGeneration: generation(binding) };
    return dispatch(
      this.runtimeFor(binding),
      binding.root,
      { runId: binding.runId, epoch: binding.epoch, controlGeneration: binding.controlGeneration, ...event, agent: binding.agent },
      {
        idempotent: driver.idempotent === true,
        canSteer: driver.canSteer,
        canStop: driver.canStop,
        queued: effect => {
          if (driver.transportAck)
            this.queuedDeliveries.push({ binding: { ...binding, agent: effect.agent }, effect, deliveryEventId: event.id });
        },
        steer: async (agent, text, effectId, eventId) => {
          let answer;
          try {
            answer = await driver.steer(agent, text, effectId, eventId);
          } finally {
            this.observe(
              'steer',
              { ...binding, agent },
              {
                effectId,
                eventId,
                deliveryEventId: event.id,
                textHash: hash(text),
                status: answer === true || answer?.accepted === true ? 'accepted' : 'unconfirmed'
              }
            );
          }
          return answer?.queued === true
            ? { queued: true }
            : answer === true || answer?.accepted === true
              ? { accepted: true }
              : { accepted: false, retryable: answer?.retryable === true };
        },
        stop: async (agent, root, effectId, eventId, effect) => {
          let answer;
          try {
            answer = await driver.stop(agent, root, effectId, eventId, effect);
          } finally {
            this.observe(
              'stop',
              { ...binding, agent },
              {
                effectId,
                eventId,
                deliveryEventId: event.id,
                status: answer === true || answer?.confirmed === true ? 'confirmed' : 'unconfirmed'
              }
            );
          }
          return answer;
        }
      }
    );
  }
  async boundary(binding, event, driver) {
    if (!this.replaced(binding)) this.seenHost(binding);
    event = this.scopedEvent(binding, event);
    const result = await this.dispatchEvent(binding, { ...event, type: 'boundary' }, driver);
    if (result.state && !result.stale && result.state.people[binding.agent]?.epoch === binding.epoch) {
      binding.controlGeneration = result.state.controlGeneration ?? 0;
      controls.delete(binding);
    }
    this.observe('boundary', binding, {
      eventId: event.id,
      allow: result.allow,
      duplicate: result.duplicate === true,
      pending: result.pending === true,
      policy: policyFacts(result.policy),
      ...this.observationSnapshot(binding, result)
    });
    return result;
  }
  // A Stop has no unique call id on most hosts. Each voluntary exit is a fresh attempt, even when the
  // model repeats its answer. Never restart a helper, a question, or a cancelled turn.
  async stopAttempt(binding, { id, resume } = {}) {
    const receipt = this.runtimeFor(binding).receipt(binding.root);
    const who = receipt.state?.people[binding.agent];
    if (binding.parent || !limited(receipt) || receipt.awaiting || !who?.active || !receipt.state.intent.persistent)
      return { allowStop: true };
    const event = {
      type: 'stop-attempt',
      epoch: binding.epoch,
      id: `stop-attempt:${hash([binding.agent, binding.serving, binding.turn, who.epoch, id ?? this.sequence(['stop', binding.root])])}`
    };
    const texts = [];
    let resumed = false;
    const driver = collectingDriver(texts, () => binding);
    if (resume)
      driver.steer = async (_agent, text, _effect, source) => {
        if (source !== event.id) return { accepted: false, retryable: true };
        await resume(text);
        resumed = true;
        return { accepted: true };
      };
    const result = await this.dispatchEvent(binding, event, driver);
    carryControl(binding, result);
    // A rejected follow-up cannot keep an idle participant alive.
    if (result.allowStop !== false || (resume && !resumed && !result.duplicate)) {
      this.withdraw(event.id);
      return { allowStop: true };
    }
    const message = result.messages[0]?.text ?? texts[0] ?? 'HURRYUP: Keep verifying the result until wrap-up.';
    return { allowStop: false, message };
  }
  async stopBlock(binding) {
    const attempt = await this.stopAttempt(binding);
    return attempt.allowStop ? null : { decision: 'block', reason: attempt.message };
  }
  toolOutcome(binding, { id, tool, errorSignature, progressed }) {
    const receipt = this.runtimeFor(binding).receipt(binding.root);
    const who = receipt.state?.people[binding.agent];
    if (!limited(receipt) || !who?.active || !tool || PRODUCT_TOOLS.includes(tool)) return null;
    return this.event(binding, {
      type: 'tool-outcome',
      id: `outcome:${hash([binding.agent, binding.turn, id])}`,
      epoch: binding.epoch,
      tool,
      errorSignature,
      progressed
    });
  }
  // Use the same handoff as the post-tool boundary. A due threshold reminder must not supersede a loop break.
  async afterTool(binding, event, driver, tool, result, failed, input) {
    // Other adapters may echo the original command or the exact hook-issued grant.
    if (
      event.work === 'status' ||
      (shellTool(tool) &&
        (sessionCommand(tool, input, this.install.launcherIdentity) || this.issuedCommands?.has(hash([binding, toolCommand(tool, input)]))))
    )
      return this.boundary(binding, { ...event, work: 'status', billable: false }, driver);
    const outcome = this.toolOutcome(binding, { id: event.id, tool, ...outcomeOf(tool, result, failed, input) });
    return this.boundary(binding, outcome?.messages.length ? { ...event, remind: false } : event, driver);
  }
  // Model-visible text for a natively refused call, such as a blocked tool's result. A policy-only
  // (remind:false) boundary emits no reminder, so this renders the same reminder and problem text
  // without creating, accepting or consuming a steer effect; due reminders stay with the next reminding boundary.
  // A refused delegation always says so (delegationRefusal), whatever reminder text accompanies it.
  // A host that clips the refusal (maxChars) keeps the refused delegation's reason whole and fits the reminder before it.
  refusal(binding, result, fallback = 'HURRYUP: Stop additional task work.', { maxChars } = {}) {
    const s = result.state,
      who = s?.people?.[binding.agent],
      refused = delegationRefusal(result.policy);
    let text = (result.messages ?? []).map(m => m.text).join('\n');
    // A participant that already finished is refused for that reason, not with a reminder about the limit's progress.
    if (!text && result.policy?.admissionReason === 'participant-inactive')
      text = 'HURRYUP: This agent has already finished its Hurry Up work. Stop additional task work.';
    if (!text)
      try {
        text = who ? reminder(s, who, result.values ?? values(s), result.problems ?? s.issues) : fallback;
      } catch {
        text = fallback;
      }
    if (!refused || text.includes(refused)) return fitSentences(text, maxChars);
    if (!maxChars || text.length + 1 + refused.length <= maxChars) return `${text} ${refused}`;
    const room = maxChars - 1 - refused.length,
      kept = room > 0 ? fitSentences(text, room) : '';
    return kept && kept.length <= room && !kept.endsWith('\u2026') ? `${kept} ${refused}` : fitSentences(refused, maxChars);
  }
  // Call only after the native transport has actually handed off its output.
  // Pure callback-return APIs have no acknowledgment and leave effects pending.
  // A callback that will not hand its queued text to the host must drop those deliveries;
  // their effects stay pending for a later boundary.
  withdraw(deliveryEventId) {
    this.queuedDeliveries = this.queuedDeliveries.filter(q => q.deliveryEventId !== deliveryEventId);
  }
  // A host handoff made after the boundary returned, such as a denial message that the host
  // places into the model-visible tool result. Only still-pending steers are accepted.
  handedOff(binding, effectIds, deliveryEventId) {
    for (const id of effectIds) {
      const saved = this.runtimeFor(binding)
        .effects(binding.root)
        .find(e => e.id === id);
      if (saved?.kind === 'steer' && saved.status === 'pending') this.accepted({ ...binding, agent: saved.agent }, saved, deliveryEventId);
    }
  }
  accepted(binding, effect, deliveryEventId) {
    this.runtimeFor(binding).acknowledge(binding.root, effect, 'accepted');
    this.observe('steer', binding, {
      effectId: effect.id,
      eventId: effect.eventId,
      deliveryEventId,
      textHash: hash(effect.text),
      status: 'accepted'
    });
  }
  // With a delivery event id, only the deliveries queued by that boundary are acknowledged (an in-process host that hands a
  // step's text over later); the others stay queued.
  handoff(only) {
    const due = only === undefined ? this.queuedDeliveries.splice(0) : this.queuedDeliveries.filter(q => q.deliveryEventId === only);
    if (only !== undefined) this.withdraw(only);
    for (const { binding, effect, deliveryEventId } of due) {
      const saved = this.runtimeFor(binding)
        .effects(binding.root)
        .find(e => e.id === effect.id);
      if (saved?.status === 'pending' && saved.claim === effect.claim) this.accepted(binding, effect, deliveryEventId);
    }
  }
  async expect(binding, activity, model = this.selectedModel(binding), { side = false } = {}) {
    const receipt = this.runtimeFor(binding).receipt(binding.root);
    const price = receipt.state?.intent.limits.cost !== undefined ? await this.selectedPrice(binding, model.provider, model.model) : null;
    check(
      receipt.state?.intent.limits.cost === undefined || price,
      'model-price',
      'The selected provider/model cannot be priced. Stop before additional model work. ' +
        pricingRemedy(this.runtimeFor(binding).read(binding.root)?.pricingFailure)
    );
    const result = this.event(binding, {
      id: `expect:${activity}`,
      type: 'expect',
      activity,
      ...(side ? { side: true } : {}),
      pending: true,
      price,
      provider: model.provider ?? null,
      model: model.model ?? null
    });
    check(!result.error, 'accounting', 'The next model request could not be registered safely. Stop additional work.');
    return result;
  }
  // Largest exact native context size this participant has reported (host-stored counts).
  contextTokens(binding, { hostCounts = false } = {}) {
    let best = 0;
    for (const { observation: o } of Object.values(this.runtimeFor(binding).accounting(binding.root)?.ledger ?? {})) {
      if (o.participant !== binding.agent || (o.basis === 'approximate' && !(hostCounts && o.source === 'host-counts'))) continue;
      const t = o.tokens ?? {},
        n = o.semantics?.inputIncludesCache
          ? t.input
          : [t.input, t.cache_read, t.cache_write].filter(Number.isSafeInteger).reduce((a, b) => a + b, 0);
      if (Number.isSafeInteger(n) && n > best) best = n;
    }
    return best;
  }
  // Stand-in for an attempt whose exact native usage is missing: the larger of the participant's
  // largest exact context and a size proxy of text the integration saw (ceil(characters / 4)), priced
  // with the selected model. It is labeled approximate, and any exact native revision replaces it.
  // Without a selected model or any measurable size it records nothing and the gap stays unknown.
  // inputTokens/outputTokens are partial host-stored counts for this attempt, when the host kept any.
  // `source` names the basis of the input estimate, which dominates cost.
  // reported: the attempt's own provider-reported buckets (input, output, cache_read, cache_write, reasoning; host counts), used
  // as they are so cache reads are priced at the cache rate; still labeled approximate (a failed attempt's counts can be partial).
  // served: the model the host names for the request once known, which prices the estimate instead of the registered one.
  async approximate(binding, { activity, inputChars = 0, outputChars = 0, inputTokens = 0, outputTokens = 0, reported, served }) {
    const state = this.runtimeFor(binding).accounting(binding.root);
    activity = this.activityFor(binding, activity);
    if (!state || Object.values(state.ledger).some(e => e.covers.includes(activity))) return null;
    const selected = served?.provider && served?.model ? served : state.activities?.[activity],
      fallback = this.selectedModel(binding),
      provider = selected?.provider ?? fallback.provider,
      model = selected?.model ?? fallback.model;
    if (!provider || !model) return null;
    const count = n => (Number.isSafeInteger(n) && n > 0 ? n : 0);
    if (reported) {
      const tokens = {
        ...emptyTokens(),
        ...Object.fromEntries(['input', 'output', 'cache_read', 'cache_write', 'reasoning'].map(k => [k, count(reported[k])]))
      };
      if (tokens.input + tokens.cache_read + tokens.cache_write + tokens.output > 0)
        return this.usage(binding, {
          activity,
          revision: 0,
          final: true,
          basis: 'approximate',
          source: 'host-counts',
          provider,
          model,
          modelVerified: false,
          tokens,
          semantics: { ...exclusiveTokens, outputIncludesReasoning: true }
        });
    }
    const host = Math.max(this.contextTokens(binding), count(inputTokens)),
      proxy = sizeTokens(count(inputChars)),
      hostOut = count(outputTokens),
      proxyOut = sizeTokens(count(outputChars));
    const input = Math.max(host, proxy),
      output = Math.max(hostOut, proxyOut);
    if (!input && !output) return null;
    return this.usage(binding, {
      activity,
      revision: 0,
      final: true,
      basis: 'approximate',
      source: host > 0 && host >= proxy ? 'host-counts' : 'size-proxy',
      provider,
      model,
      modelVerified: false,
      tokens: { ...emptyTokens(), input, output },
      semantics: exclusiveTokens
    });
  }
  async usage(
    binding,
    {
      activity,
      revision = 1,
      final = true,
      provider,
      model,
      tokens,
      semantics,
      aggregate = false,
      covers,
      modelVerified = true,
      side = false,
      basis,
      source
    }
  ) {
    const receipt = this.runtimeFor(binding).receipt(binding.root);
    activity = this.activityFor(binding, activity);
    if (covers && binding.serving) covers = covers.map(a => this.activityFor(binding, a)).sort();
    const prior = receipt.state?.ledger[activity]?.observation;
    // The price already found for the same native provider/model is kept (mapped, --price-as or its own).
    const retained =
      prior?.price && prior.nativeProviderHash === hash(provider) && prior.nativeModelHash === hash(model) ? prior.price : null;
    // Unverified served models stay unpriced unless explicitly estimated with the selected model.
    const price =
      (!modelVerified && basis !== 'approximate') || receipt.state?.intent.limits.cost === undefined
        ? null
        : (retained ?? (await this.selectedPrice(binding, provider, model)));
    const normalized = { ...tokens };
    // Missing native buckets remain missing and therefore unknown.
    const observation = {
      id: activity,
      participant: binding.agent,
      revision,
      final,
      provider: price?.provider ?? provider,
      model: price?.model ?? model,
      tokens: normalized,
      semantics,
      price,
      aggregate,
      modelVerified,
      // An admitted compaction keeps its role even if only an estimate ever arrives.
      ...(side || (receipt.state ?? receipt.baseline)?.activities?.[activity]?.side ? { side: true } : {}),
      nativeProviderHash: typeof provider === 'string' ? hash(provider) : null,
      nativeModelHash: typeof model === 'string' ? hash(model) : null,
      ...(covers ? { covers } : {}),
      ...(basis === 'approximate' ? { basis, source } : {})
    };
    if (prior && hash(prior) === hash(observation)) return { allow: true, duplicate: true };
    return this.event(binding, { id: `usage:${hash([activity, revision, observation])}`, type: 'usage', observation });
  }
  // A side request: a model request the CLI makes on its own outside the conversation (a title, a compaction, a classifier),
  // reported after it ran, never admitted by a boundary. Its usage is counted under binding as activity, except under a cost
  // limit: one whose model has no price (yet) is left out for now ('retry': the caller may offer it again later), and one
  // whose price lacks a rate its tokens need is left out for good ('dropped'). Neither makes the cost unknown. One with no
  // tokens, or whose request is gone, is 'dropped'. prices keeps each model's lookup for one caller's pass. Returns
  // 'counted', 'retry' or 'dropped'.
  async sideUsage(binding, { activity, provider, model, tokens, semantics }, prices = new Map()) {
    const state = this.runtimeFor(binding).accounting(binding.root);
    if (!state || !Object.values(tokens).some(Boolean)) return 'dropped';
    if (state.intent.limits.cost !== undefined) {
      const key = hash([provider ?? null, model ?? null]);
      if (!prices.has(key)) prices.set(key, await this.price(provider, model));
      const price = prices.get(key);
      if (!price) return 'retry';
      try {
        estimate(price, { provider: price.provider, model: price.model, tokens, semantics });
      } catch {
        return 'dropped';
      }
    }
    const result = await this.usage(binding, { activity, provider, model, final: true, tokens, semantics, side: true });
    return result?.error ? 'retry' : 'counted';
  }
  // A helper that finished and then got more work from its parent (a message, a resume or a follow-up task: delegation the
  // parent's own boundary admitted) continues under the same root, on the same clock and budget, with a new participant epoch.
  // Only while the parent still works and before the limit (after it, the parent's follow-up is refused as delegation); a
  // helper the product stopped is never revived by a later step. verified: the host's own record names this request as the
  // one that started the helper's new work (a Codex helper's turn, codex-lifecycle.mjs), so its parent need not still work: a
  // sibling may have sent it.
  revive(binding, identity, { verified = false } = {}) {
    if (!binding?.parent) return false;
    const s = this.runtimeFor(binding).accounting(binding.root),
      who = s?.people?.[binding.agent];
    if (!who || who.active || s.triggered || (!verified && !s.people[binding.parent]?.active)) return false;
    const next = this.resumeExecution(binding, who, s);
    if (next) this.continuation(next, 'helper-resumed', identity);
    return next;
  }
  // A root whose host continued its finished request on its own, with no new user input (a helper's result arriving after the
  // turn ended, a follow-up the host queued), works under the same limit again with a new participant epoch. Unlike a
  // helper's revival this is allowed after the limit: the host runs the continuation either way, and an active root gets the
  // limit's refusals and reminders.
  resumeRoot(binding, identity, transfer = false) {
    if (!binding || binding.parent) return false;
    checkContinuation(this.runtimeFor(binding).receipt(binding.root));
    const s = this.runtimeFor(binding).accounting(binding.root),
      who = s?.people?.[binding.agent];
    if (!who || (who.active && !transfer)) return who?.active ? binding : false;
    const next = this.resumeExecution(binding, who, s);
    if (next) this.continuation(next, 'native-step-without-user', identity);
    return next;
  }
  resumeExecution(binding, who, state) {
    const expectedEpoch = who.epoch ?? 0,
      epoch = expectedEpoch + 1;
    if ((binding.epoch ?? 0) !== expectedEpoch) return false;
    const next = this.setBinding(binding.session, binding.turn, { ...binding, epoch }, () => {
      const result = this.runtimeFor(binding).event(binding.root, {
        id: 'resume:' + hash([binding.agent, epoch]),
        type: 'resume',
        agent: binding.agent,
        trusted: true,
        epoch,
        expectedEpoch,
        controlGeneration: state.controlGeneration ?? 0
      });
      check(!result.error && !result.stale && !result.duplicate, 'owner', 'The participant has already resumed.');
    });
    return next;
  }
  refreshT3(current, t3) {
    if (!sameT3Request(current.t3, t3) || (hash(current.t3) === hash(t3) && !this.replaced(current))) return current;
    const next = { ...current, t3 };
    if (current.t3.instance !== t3.instance && this.tracking(current)) return this.resumeRoot(next, ['provider', t3.run], true) || current;
    return this.setBinding(current.session, current.turn, next);
  }
  // A turn the host started on its own, with no new user input (a background task's result arriving after the turn ended, a
  // goal it keeps working on): it continues the session's latest root request under the same limit, never a new request read
  // from the host's own text. null when the session has no root request.
  // current: the request's binding, by default the session's own (T3 Code may continue a request in a new native session).
  // t3: the T3 Code run that continues the request (t3.mjs). kept: Hurry Up could not match the turn to T3's records
  // (hooks.mjs); keptTurn marks it for this turn alone. Each turn is first recorded with the request (keepTurn). capture: the
  // hash of the user's text this turn carries (receive: a reply the request already took, delivered again).
  continueRoot(session, turn, current = this.lookup(session), t3 = null, { kept = false, capture } = {}) {
    if (!current || current.parent) return null;
    const receipt = this.runtimeFor(current).receipt(current.root);
    checkContinuation(receipt);
    if (receipt.hostIssue || (t3 && receipt.commandIssue)) return null;
    if (
      current.turn === String(turn) &&
      current.session === String(session) &&
      (current.serving ?? current.root.installation) === this.install.installationId
    ) {
      current = this.refreshT3(current, t3);
      if ((limited(receipt) || receipt.baseline) && !this.tracking(current))
        return this.resumeRoot(current, ['follow-up', String(turn)]) || current;
      return current;
    }
    this.keepTurn(this.serving(current), turn);
    const next = this.serving({ ...current, session: String(session) });
    const owner = this.runtimeFor(current);
    const state = receipt.state ?? receipt.baseline,
      who = state?.people[current.agent];
    const transfer = current.session !== next.session || current.serving !== next.serving || (t3 && t3.instance !== current.t3?.instance);
    const resume = !receipt.closed && who && (!who.active || transfer);
    const epoch = (who?.epoch ?? 0) + Number(Boolean(resume));
    if (resume) check((current.epoch ?? 0) === (who.epoch ?? 0), 'owner', 'The request has already moved to a newer execution.');
    const binding = this.setBinding(
      session,
      turn,
      {
        ...next,
        epoch,
        session: String(session),
        turn: String(turn),
        continued: true,
        ...(capture ? { captureHash: capture } : {}),
        ...(t3 ? { t3 } : {}),
        ...(kept ? { keptTurn: String(turn) } : {})
      },
      resume
        ? () => {
            const result = owner.event(current.root, {
              id: 'resume:' + hash([current.agent, epoch]),
              type: 'resume',
              agent: current.agent,
              trusted: true,
              epoch,
              expectedEpoch: epoch - 1,
              controlGeneration: state.controlGeneration ?? 0
            });
            check(!result.error && !result.stale && !result.duplicate, 'owner', 'The request has already moved to a newer execution.');
          }
        : undefined
    );
    if (resume) this.continuation(binding, 'native-step-without-user', ['follow-up', String(turn)]);
    return binding;
  }
  // Where usage is read from the transcript by turn, a turn of the request that neither started it nor is named by a reply it
  // took (a turn the host continues it in, or one that carries a reply known by the host's message id) is recorded with the
  // request (Runtime.continued) before it is used, so a failure leaves the turn unseen and the next hook records it again;
  // beyond the most a request keeps, its usage could not be read, so a cost limit's cost so far becomes unknown.
  keepTurn(current, turn) {
    // Foreign sessions keep their transcript cursors in a different installation. Even a
    // provider with no usage feed must leave evidence on the owner before serving the turn.
    if (!this.policy.transcriptTurns && !current.serving) return;
    if (this.runtimeFor(current).continued(current.root, String(turn), Boolean(current.serving))) return;
    const activity = `continued-turns:${hash(current.root)}`,
      result = this.event(current, { id: `expect:${activity}`, type: 'expect', activity, pending: false, price: null });
    check(!result.error, 'transcript-accounting', 'Hurry Up could not record this turn of the request. Stop task work and check status.');
  }
  // A new user request in a session ends the session's previous root request when the host never reported its end (no final
  // Stop). Its helpers are left as they are: they may still be working under that request's limit. reply: the user message's
  // identity, where the host records one (T3 Code); a reply the request already took is not a new request.
  async supersede(session, turn, reply, prompt) {
    const previous = this.lookup(session);
    if (
      !previous ||
      previous.parent ||
      previous.turn === String(turn) ||
      !this.openTurn(previous) ||
      this.question(previous) ||
      this.revisionTarget(previous, prompt) ||
      canWithdraw(this.runtimeFor(previous).receipt(previous.root), prompt) ||
      (reply !== undefined && this.answered(previous, reply))
    )
      return;
    const identity = hash(['superseded', previous.turn, String(turn)]);
    await this.settleInflight(previous, identity);
    this.finish(previous, identity, { superseded: true });
  }
  // Destructive callbacks always use the execution captured before any await.
  finish(binding, identity, { epoch = binding.epoch, controlGeneration = generation(binding), superseded = false } = {}) {
    const eventId = epoch ? `finish:${identity}:${epoch}` : `finish:${identity}`,
      result = this.event(binding, { id: eventId, type: 'finish', epoch, controlGeneration });
    if (result.stale) return result;
    if (!result.inactive || (!superseded && this.policy.transcriptTurns) || !this.runtimeFor(binding).receipt(binding.root).baseline)
      this.observe('finish', binding, { eventId, ...this.observationSnapshot(binding, result) });
    return result;
  }
  // A request that can no longer settle (its host session ended) is charged an estimate; if none is possible it stops counting
  // as in flight and stays unknown. Either way it no longer holds the participant open. options.only: settle only these
  // requests (those in flight when the caller found the participant's work over).
  async settleInflight(binding, identity, { only } = {}) {
    binding = accountingCopy(binding);
    for (const [activity, agent] of Object.entries(this.runtimeFor(binding).read(binding.root)?.inflight ?? {})) {
      if (agent !== binding.agent || (only && !only.includes(activity))) continue;
      const registered = this.runtimeFor(binding).read(binding.root).activities?.[activity];
      if ((registered?.epoch ?? 0) > binding.epoch) continue;
      // Its size is unknown: use this participant's largest host-counted context, else its parent's (a helper's first request
      // carries at least its delegation; charging the parent's context over- rather than under-estimates).
      const parent = binding.parent ? { ...binding, agent: binding.parent } : null;
      const inputTokens =
        this.contextTokens(binding, { hostCounts: true }) || (parent ? this.contextTokens(parent, { hostCounts: true }) : 0);
      await this.approximate(binding, { activity, inputTokens });
      if (this.runtimeFor(binding).read(binding.root)?.inflight[activity] === binding.agent)
        this.event(binding, { id: `abandoned:${hash([identity, activity])}`, type: 'attempt-end', activity });
    }
  }
  // Synchronous form for host teardown and process exit, where nothing can be awaited: the estimate uses the price the request
  // was registered with (no lookup), else the request stops counting as in flight and its cost stays unknown.
  settleInflightNow(binding, identity) {
    const parent = binding.parent ? { ...binding, agent: binding.parent } : null;
    for (const [activity, agent] of Object.entries(this.runtimeFor(binding).read(binding.root)?.inflight ?? {})) {
      if (agent !== binding.agent) continue;
      const state = this.runtimeFor(binding).read(binding.root),
        registered = state.activities?.[activity],
        price = registered?.price ?? null;
      if ((registered?.epoch ?? 0) > binding.epoch) continue;
      const input = this.contextTokens(binding, { hostCounts: true }) || (parent ? this.contextTokens(parent, { hostCounts: true }) : 0);
      if (price && input > 0 && !Object.values(state.ledger).some(e => e.covers.includes(activity))) {
        const observation = {
          id: activity,
          participant: binding.agent,
          revision: 0,
          final: true,
          provider: price.provider,
          model: price.model,
          tokens: { ...emptyTokens(), input },
          semantics: exclusiveTokens,
          price,
          aggregate: false,
          modelVerified: false,
          nativeProviderHash: hash(registered.provider ?? price.provider),
          nativeModelHash: hash(registered.model ?? price.model),
          basis: 'approximate',
          source: 'host-counts'
        };
        this.event(binding, { id: `usage:${hash([activity, 0, observation])}`, type: 'usage', observation });
      }
      if (this.runtimeFor(binding).read(binding.root)?.inflight[activity] === binding.agent)
        this.event(binding, { id: `abandoned:${hash([identity, activity])}`, type: 'attempt-end', activity });
    }
  }
  // Finishes every still-active helper under this root participant, deepest first, after settling its in-flight requests.
  async endHelpers(root, identity) {
    const state = this.runtimeFor(root).read(root.root);
    const sameExecution = s => (s?.people[root.agent]?.epoch ?? 0) === root.epoch && (s?.controlGeneration ?? 0) === generation(root);
    if (!state || !sameExecution(state)) return;
    const under = agent => {
      let cur = agent,
        p = state.people[agent],
        n = 0;
      while (p?.parent && n++ < 256) {
        // Stop before crossing into a T3 Code delegated task: its process owns its own native helpers.
        if (this.lookup(this.localAgent(cur))?.t3) return 0;
        if (p.parent === root.agent) return n;
        cur = p.parent;
        p = state.people[cur];
      }
      return 0;
    };
    const helpers = Object.entries(state.people)
      .filter(([agent, person]) => agent !== root.agent && person.active && under(agent))
      .sort((a, b) => under(b[0]) - under(a[0]));
    for (const [agent, person] of helpers) {
      const binding = this.lookup(this.localAgent(agent));
      // A T3 Code delegated task runs in its own CLI process and keeps running.
      if (
        !binding ||
        binding.runId !== root.runId ||
        hash(binding.root) !== hash(root.root) ||
        binding.t3 ||
        person.epoch !== binding.epoch
      )
        continue;
      const child = accountingCopy(root, binding);
      await this.settleInflight(child, identity);
      if (!sameExecution(this.runtimeFor(root).read(root.root))) return;
      this.finish(child, hash([identity, agent]));
    }
  }
  confirmStop(binding, identity) {
    const state = this.runtimeFor(binding).read(binding.root);
    if (state?.intent.mode !== 'immediate' || !['requested', 'unconfirmed'].includes(state.people[binding.agent]?.stop)) return;
    const result = this.event(binding, { id: identity, type: 'stop-result', confirmed: true });
    if (result.stale || result.error) return;
    for (const effect of result.confirmedStops ?? [])
      this.observe('stop', binding, { effectId: effect.id, eventId: effect.eventId, deliveryEventId: identity, status: 'confirmed' });
  }
  // The root's outstanding question to the user, if any: task work waits for the next user turn.
  question(binding) {
    const r = this.runtimeFor(binding).receipt(binding.root);
    return r.awaiting && !r.hostIssue ? r.state.intent.questions[0] : null;
  }
  // Whether the reply with this identity (answer) answered the root's question, or ended the request at the clarification cap.
  answered(binding, identity) {
    const r = this.runtimeFor(binding).receipt(binding.root),
      id = String(identity);
    return r.clarifications.some(c => c.turn === id) || r.revisions?.some(r => r.turn === id) || r.closed?.turn === id;
  }
  // The user's answer in a question form the agent opened (formAnswers), or typed into the running turn, answers Hurry Up's
  // outstanding question, as the next typed message would (receive), within the same turn. identity: the reply's own; the same
  // reply again changes nothing. A reply that reaches the clarification cap ends the request.
  answer(binding, identity, reply) {
    if (
      binding.parent ||
      (!this.question(binding) && !canWithdraw(this.runtimeFor(binding).receipt(binding.root), reply) && !this.answered(binding, identity))
    )
      return null;
    const before = this.observationSnapshot(binding),
      receipt = this.runtimeFor(binding).clarify(binding.root, nativeId(identity), reply);
    if (receipt.duplicate) return receipt;
    Object.assign(
      binding,
      this.setBinding(binding.session, binding.turn, { ...binding, epoch: receipt.state.people[binding.agent].epoch })
    );
    if (receipt.closed) {
      this.observe('finish', binding, {
        eventId: `finish:${receipt.closed.reason}:${hash(identity)}`,
        ...this.observationSnapshot(binding)
      });
      return receipt;
    }
    this.observe('capture', binding, {
      requestHash: hash(reply),
      receivedAt: receipt.received.wall,
      status: receipt.reading.status,
      clarification: true
    });
    this.continuation(binding, 'clarification-received', identity, before);
    this.activation(binding, receipt, { path: receipt.explicit ? 'explicit' : 'automatic' });
    if (!receipt.awaiting) this.continuation(binding, 'clarification-committed', identity, before);
    return receipt;
  }
  active(binding) {
    try {
      return this.runtimeFor(binding).read(binding.root)?.people[binding.agent]?.active === true;
    } catch {
      return false;
    }
  }
}

export const emptyTokens = () => Object.fromEntries(TOKEN_FIELDS.map(k => [k, 0]));
// Characters of model-visible text in native message structures, for the size-proxy estimate.
// Identifiers, roles and binary/base64 media payloads are not text.
const NOT_TEXT = new Set([
  'id',
  'type',
  'role',
  'signature',
  'data',
  'mimeType',
  'media_type',
  'url',
  'image',
  'source',
  'timestamp',
  'providerID',
  'modelID',
  'sessionID',
  'messageID'
]);
export function textSize(value, depth = 0) {
  if (typeof value === 'string') return value.length;
  if (!value || typeof value !== 'object' || depth > 32) return 0;
  if (Array.isArray(value)) return value.reduce((n, v) => n + textSize(v, depth + 1), 0);
  return Object.entries(value).reduce((n, [k, v]) => (NOT_TEXT.has(k) ? n : n + textSize(v, depth + 1)), 0);
}
export const exclusiveTokens = Object.freeze({
  inputIncludesCache: false,
  outputIncludesReasoning: false,
  inputIncludesAudio: false,
  outputIncludesAudio: false
});
