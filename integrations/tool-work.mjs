import { check } from '../src/value.mjs';
import { STATUS_NAME, CLOCK_NAME } from '../src/semantic.mjs';
import { sessionCommand } from './shell.mjs';
import { t3ShellWork } from './t3-shell.mjs';

export const READ_TOOLS = Object.freeze([STATUS_NAME, CLOCK_NAME]);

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
