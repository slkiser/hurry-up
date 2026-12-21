# Hurry Up guide

Use **hurry-up** to set a deadline or estimated API spend cap. Use **persist** to keep an agent testing and improving toward a time or spend target. Helpers share the same limits.

[Installer](#installer) · [T3 Code](#inside-t3-code) · [Use](#use) · [Modes](#modes) · [Costs](#estimated-api-cost) · [Host support](#supported-clis) · [Troubleshooting](#stuck-requests)

## Installer

With Node.js 22.16 or newer and pnpm, run

```sh
pnpm dlx hurry-up install
```

Review the detected CLIs and T3 Code profiles. Confirm once to install for all listed profiles or choose a subset. Defaults are **global**, **Stop and report** and **CLI only**. The installer adds both skills plus host hooks or a native extension. It keeps a private runtime copy and tracks each owned change.

- **Installed** means registration succeeded. Claude Code, OpenCode and Cursor reload automatically. Use `/reload` in Pi. Start a fresh session in Antigravity or Copilot and restart Grok. Approve project trust prompts where required.
- **Needs approval** means Codex hasn't loaded the hooks yet. Run the printed `CODEX_HOME='…' codex` command, approve Hurry Up in `/hooks`, then start a fresh session.
- **Verified active** means Hurry Up observed the host loading the installed hooks or extension. Look for a separate active confirmation for each limited request.

Claude Code and Codex use direct hook installation. If the installer detects an enabled legacy marketplace plugin, it skips that profile and prints the profile-specific uninstall command. Run the command and repeat the installation.

### Inside T3 Code

Global discovery includes T3 Code Stable and Nightly on macOS and Linux. The installer reads enabled providers in `userdata/settings.json` and `dev/settings.json` under `T3CODE_HOME` (default `~/.t3`). It leaves T3 settings untouched and groups paths that resolve to the same profile.

- Claude Code uses the configured home, then `CLAUDE_CONFIG_DIR`, then `~/.claude`.
- Codex can link a shadow profile to a shared hooks file. Approve Hurry Up in `/hooks` for the Codex home T3 runs. Approval keys include the path to that profile’s hooks file. The shadow links stay in place.
- Antigravity uses each account's own `providers/antigravity/<hash>/config` folder. Accounts may share skills and the optional status server. Hook or MCP settings disable T3's background text generation for the profile.

Use `--host-home` with an absolute configuration folder to target one profile. Use the same folder for updates, status and uninstall. See [T3 Code limits and helpers](#t3-code-limits-and-helpers).

### CLI options

For scripts, pass the host and scope with `--yes`. The installer keeps a shared launcher at `~/.hurry-up/bin/hurry-up.mjs` until the last profile is removed. Session commands work after the temporary package is gone. Use `node ~/.hurry-up/bin/hurry-up.mjs` for `arm`, `clock` and `status --current`. In shells without tilde expansion use a quoted absolute path with forward slashes. For installer commands use `pnpm dlx hurry-up` or install the full CLI globally for the short `hurry-up` command.

```sh
pnpm dlx hurry-up install --host all --scope global --yes
pnpm add --global hurry-up
hurry-up install --host claude --scope global --dry-run
hurry-up install --host claude --scope global --mcp --yes
hurry-up verify --host claude --scope global
hurry-up uninstall --host claude --scope global --yes
```

- `--host` accepts `codex`, `claude`, `opencode`, `pi`, `grok`, `antigravity`, `copilot`, `cursor` or `all`. Use `--scope project` for one repository. Use `--executable` for a single CLI outside PATH.
- `--activation both` installs both skills and enables shortcuts. `automatic` omits the skills. `explicit` requires explicit invocation for shortcuts. Use `--mode` to choose [what happens at the limit](#modes).
- `--mcp` registers read-only Model Context Protocol tools `hurryup_clock` and `hurryup_status` on the six hook hosts. OpenCode and Pi have native tools. Reinstall without the flag to remove the managed server. Other servers stay in place. A shared Antigravity server remains while another profile uses it.

**Skills only** — `pnpm dlx skills add slkiser/hurry-up` offers both skills. A skill can guide setup, but enforcement needs hooks or an extension. The agent offers one tailored command and waits for permission. After reload or approval, send the request again. The installer preserves identical shared copies and links and reports version conflicts.

## Use

Name the skill and ask for it directly. For a deadline or cap, say “Use hurry-up so this refactor stays under $2” or “Use hurry up to finish within ten minutes.” To keep improving after the goal is met, say “Use persist to keep improving test coverage until $2 of API spend.”

A time or dollar amount alone does not request a skill. Neither do quotes, examples, explanations, negations or pasted text. The agent decides whether a named request fits the skill. Codex 0.176 and newer hide skill descriptions by default. Explicitly choose `$hurry-up` or `$persist` in Codex, `/hurry-up` or `/persist` in Claude Code, or the corresponding skill in your host.

For immediate activation with automatic detection enabled, put a shortcut or a complete named request on the first line. Put the task on the next line. Capitalization is flexible. One final period or exclamation mark is optional. A question mark prevents activation.

```text
HURRY UP 10m $2
Fix the parser and run the focused tests.
```

```text
PERSIST 30m
Keep testing the import with real files and fix failures.
```

Examples include `Use hurry up for 4 hours.`, `Please use HURRY-UP 5 hours`, `Use hurry-up for 2h and $5`, `Use persist for 30 minutes`, `Please use persist for $2` and `PERSIST 30m!`. A line like `Use hurry up for 4 hours to refactor the parser` includes task prose, so the hooks leave it to the skill. With explicit-only activation, use your host's slash or dollar shortcut.

Use durations such as `90s`, `1.5h` or `1h30m` and estimated API prices such as `$3` or `50c`. With both limits, the first one reached wins. For a named request without an active confirmation, the skill runs a standalone command such as `node ~/.hurry-up/bin/hurry-up.mjs arm --cap 10m --spend 2` or `node ~/.hurry-up/bin/hurry-up.mjs arm --persist --spend 3` before task work or delegation. These commands require the current host session. Wait for the active confirmation. The clock counts from receipt of the user message.

### Changing a running limit

In Claude Code, Codex or Antigravity, type a control on the first line of a message in the main conversation. Only a direct human message can change a running limit. Either product name works. The mode and persistence setting stay the same.

- `HURRY UP SET 4h` replaces all limits. If one hour has elapsed, three hours remain. `PERSIST SET 2h $5` keeps both a time and a spend limit. An already exhausted total takes effect immediately.
- `HURRY UP EXTEND 30m` adds 30 minutes to the time limit. `PERSIST EXTEND 15m $1` increases both existing limits. Work can resume once every limit has allowance left.
- `HURRY UP OFF`, `PERSIST OFF`, `no limit` or `cancel hurry up` as the entire message withdraws the limit or dismisses an open question. Ordinary work may continue. Use the host's stop control to stop the agent. Bare `cancel` is left to the host.

The original start time, accrued usage and helper assignments carry over. Look for confirmation of the updated totals and remaining allowance. The controls accept the shortcut spellings and an optional final period, including `$hurry-up SET 1h.` and `/persist EXTEND 10m`. Use positive amounts. Antigravity accepts time only. Adding spend requires verifiable usage from the start of the request. An invalid change leaves the current limit in place. You cannot withdraw or raise an always-on ceiling.

When Hurry Up asks for clarification, reply with a complete shortcut such as `HURRY UP 30m`. The clock keeps running. After eight unclear replies, an always-on cap applies from the original start time. Without an always-on cap, task work is blocked. Send a fresh request with a valid first line and the task below. For ordinary work, start a new request without a limit or send `HURRY UP OFF` yourself in the main conversation to unblock the current request.

### Persistent-mode styled runs

`PERSIST 30m`, `PERSIST $3` and `PERSIST 30m $3` ask the agent to check the least-proven parts of the request and improve them while the budget lasts. A cap alone allows an early finish.

- **Wrap-up reserve** — The final 10% is for verification, closing helpers and handing off. A 30-minute run can finish after 27 minutes. Set the reserve to zero to keep checking until the limit.
- **Idle exit** — An early stop with no substantive tool work gets a warning. A second consecutive empty stop is allowed. Task work, delegation or a successful tool result resets the streak. Reading the clock or status does not.
- **Reminder cap** — The default is 12 through one hour, then two more per started ten minutes, up to 60. A two-hour run allows 24 checks and a four-hour run allows 48. Cursor's installed `loop_limit` is 60. Copilot CLI allows at most eight consecutive blocks.

Cancellation, repeated failures or the host's own continuation limit can end work sooner. Persistence cannot guarantee a minimum runtime or spend.

### Defaults and the clock

Set personal defaults in `~/.hurry-up/config.json`. A project's `.hurry-up.json` overrides individual settings for new requests in that project. Both files are optional.

```json
{
  "defaultCap": { "timeMs": 1200000, "cost": 5, "mode": "stop-and-report" },
  "disabledPaths": ["~/projects/quiet-repo"],
  "wrapUpReservePct": 10,
  "loopGuard": { "enabled": true, "sameErrorLimit": 4 }
}
```

`disabledPaths` is a personal setting in `~/.hurry-up/config.json` or the `config.json` in `HURRY_UP_CONFIG_HOME` when set. Project files (`.hurry-up.json`) reject it. List absolute paths or paths starting with `~` for your home directory. Each entry covers the directory and its subdirectories. Listing a repository also covers its linked Git worktrees. In those locations, automatic phrase detection, `defaultCap.alwaysOn`, and explicit slash, dollar or skill invocations cannot start a limit. Existing requests and their helpers keep their limits.

Elsewhere, calling the skill or typing `HURRY UP` without a limit gives the agent 20 minutes or $5 of estimated API cost with these settings, whichever runs out first. A limit in your prompt takes precedence over the entire default cap.

Set `"persistent": true` inside `defaultCap` to request persistence by default. Set `"alwaysOn": true` inside `defaultCap` to apply the cap to ordinary prompts too. For Grok Build, Antigravity, GitHub Copilot CLI and Cursor, use a time limit alone. Without a default cap, include an explicit amount.

The loop guard watches reported tool results. After four consecutive matching failures by default, nudge mode asks the agent to change approach or report the blocker. Stricter modes stop task work. A successful tool call clears the streak. Antigravity's integration only checks tools before they run.

During a request, the agent can use `node ~/.hurry-up/bin/hurry-up.mjs clock` to check the remaining time, reserve and estimated budget. `node ~/.hurry-up/bin/hurry-up.mjs status --current` adds report details and overages.

Run `hurry-up status --live` for one line per active request across installed hosts. For scripts, `hurry-up status --live --json` returns an `active` array with `host`, `scope` and `snapshot`. Times are milliseconds and cost fields are strings in billionths of a dollar, or `null` when unavailable. Neither display includes prompt text.

## Modes

| Mode | At the limit |
| --- | --- |
| `nudge` | Remind the agent to finish and report. Refuse new helpers. |
| `stop-and-report` (default) | Refuse task work and allow a final report. |
| `kill` | Request cancellation of the run and its helpers. A reply may never arrive. |

**Only OpenCode and Pi support cancellation.** Nudge still allows ordinary tools because Hurry Up can't distinguish finishing work from starting something new. Use `stop-and-report` to block task work.

Pick a mode at install with `--mode`, or append `nudge`, `stop-and-report` or `kill` to the shortcut line. Existing settings using `finish`, `stop-now` and `immediate` still work.

## Limits

Input while the agent works belongs to the current request. Interrupting a turn and sending a new prompt starts a new request. Grok Build also treats typing during a turn as a new request.

A host-initiated continuation such as a background result or Codex `/goal` keeps the original limit, even after the limit is reached. Scheduled prompts such as Claude Code cron start new requests.

### Estimated API cost

**Claude Code, Codex, OpenCode and Pi** can estimate API cost. **Grok Build, Antigravity, GitHub Copilot CLI and Cursor** support time only and refuse cost limits. No supported host reports subscription quota per task. Hurry Up refuses quota limits.

The estimate uses public [models.dev](https://models.dev) prices. Your provider's bill can differ. Missing exact usage is marked approximate. Re-sent context counts at full input price until the host reports cache hits, so an estimate can reach the limit early. An in-flight request can overshoot.

<details>
<summary>Coverage, model pricing and gateways</summary>

- **Compaction** — Hurry Up counts conversation summaries on Codex, OpenCode and Pi, estimates them on Claude Code, and includes Pi branch summaries and cache warming.
- **Missing usage** — Claude Code omits session titles, prompt suggestions, memory and `/btw` requests. OpenCode omits session titles. Side requests with no model price and requests made between tasks are excluded.
- **Missing prices** — An unknown or zero-priced model cannot normally use a cost limit. Explicit free models ending in `-free`, `:free` or `/free` keep a zero price. A router that selects the model for you may list a zero price. Pick a specific model or map the reported name to its actual price.
- **Pricing map** — Use `--pricing-map prices.json` at install with a mapping such as `{"openrouter/auto":{"provider":"anthropic","model":"claude-sonnet-4-6"}}`. An explicit mapping takes priority, even if the price is zero. A zero price never triggers a cost limit.
- **Your own gateway** — If your gateway charges the provider's published price, pass `--price-as anthropic` or another models.dev provider name at each install. This looks up the same model under that provider only when the reported provider has no entry. Existing prices, including zero entries, still apply. A model missing from both providers is refused.

With a custom `ANTHROPIC_BASE_URL`, Claude Code needs a matching price configuration. A markup, flat fee or different served model can make estimates inaccurate. Check your setting with `hurry-up status`.

</details>

### Privacy and local records

Hurry Up downloads public prices when you set a cost limit. Prompts and code stay local to Hurry Up. Private records live under `HURRYUP_HOME`, by default `~/Library/Application Support/HurryUp` on macOS, `~/.local/state/hurry-up` on Linux or `%LOCALAPPDATA%\HurryUp` on Windows.

- Ordinary prompts are stored as hashes. Active and ambiguous requests retain your original words so Hurry Up can verify the limit.
- T3 Code temporarily records delegated task text to recognize helpers. Diagnostics in `observations.jsonl` contain hashes, counts and timings. Files rotate at 32 MiB, keeping two older copies.
- Uninstall keeps local records. Add `--purge` to uninstall to remove them, including after a previous uninstall.

## Supported CLIs

| CLI | CLI versions and verification | Helper agents | `kill` mode |
| --- | --- | --- | --- |
| Codex CLI | 0.147.0, 0.157.0, 0.160.0, 0.163.0, 0.164.0, 0.166.0, 0.177.1, 0.177.3 | Yes | No |
| Claude Code | 2.1.222, 2.1.281, 2.1.301, 2.1.310, 2.1.316, 2.1.332, 2.1.346 | Yes | No |
| OpenCode | 1.18.27, 1.19.1, 1.19.4, 1.19.6, 2.0.29, 2.0.30, 2.1.4, 2.2.5, 2.5.1 | Yes | Yes |
| Pi | 0.84.4, 1.0.0, 1.3.0, 1.4.0, 1.5.0, 1.10.0 | No | Yes |
| Grok Build | 1.0.44, 1.0.45, 1.0.60, 1.0.70 (1.0.106 upstream docs) | Yes | No, time only |
| Antigravity CLI | 1.2.16, 1.3.6, 1.4.7, 1.5.0, 1.5.30 | Yes | No, time only |
| GitHub Copilot CLI | Experimental, docs only (1.0.125) | Yes | No, time only |
| Cursor (Agents Window) | Experimental, docs only (2026.10.01) | Yes | No, time only |

Hurry Up installs and enforces limits on untested CLI versions. `hurry-up status` flags those versions with `UNTESTED CLI VERSION`. If a CLI changes information Hurry Up needs, the request explains what Hurry Up can't do, such as enforcing a cost limit without usage data.

When Hurry Up can read the running version, the first limit announcement also flags an untested version.

Pi and package-installed OpenCode report the version at startup. Claude Code reports it in session transcripts, which can be empty on the first message.

Cursor sends `cursor_version` in every hook payload. Hurry Up checks the running Codex and GitHub Copilot CLI programs first (falling back to the Codex session file if unavailable or slow). For other OpenCode installs, Grok Build and Antigravity CLI, check the version with `hurry-up status`.

Windows coverage comes from CI on Node 22, 24 and 26. Live Windows CLI runs are unverified. Private state permissions are checked before installation. A hook that runs out of time during its checks refuses the tool call.

### Codex helpers and shells

A helper belongs to the request that started it. Work from the same request shares its limit. If either request has a limit, start a new helper instead of sending work to another request's helper. `codex exec --ephemeral` has no session file, so cost limits are unavailable there.

<details>
<summary>How helper costs and interactive commands are checked</summary>

- If work crosses requests despite the check, the helper's original request isn't charged for the extra work. The sending request's cost becomes unknown and further paid work is blocked under a cost limit.
- Codex can interrupt a helper without a hook. Hurry Up rereads helper session files on `interrupt_agent`, at the end of each main turn and at session end. This catches turns interrupted before any tool call.
- Missing, oversized or malformed session files can leave cost unknown. This includes a helper interrupted before Hurry Up learns its file name.

Codex `write_stdin` can send commands to an open terminal without another tool check. Under a limit, Hurry Up blocks interactive shells, terminal wrappers (`tmux`, `screen`), interactive SSH and container shells. Exit an existing interactive shell or start a new session before setting a limit.

Commands passed through runners, command strings and substitutions are checked. Files and nonterminal pipes can supply input. Commands hidden inside scripts, arbitrary programs or editor prompts are outside that check.

</details>

### OpenCode 2

`hurry-up install --host opencode` installs one plugin file that both OpenCode 1 and OpenCode 2 load. In OpenCode 2, Hurry Up's note that a limit is active is added to your message and shown with it, since OpenCode 2 has no hidden message parts. Model requests another plugin makes with `session.generate`, including OpenCode 2's `/goal` reviewer, aren't counted. Neither are text, image or decision requests through OpenCode 2's stateless generation APIs, which its image tool and plugins use.

With `experimental.background_compaction` enabled, each background summary counts toward the request that started it. Hurry Up estimates the cost from the summary's size. OpenCode reports usage only when a later compaction uses that summary, sometimes after the request ends. A summary OpenCode discards, or whose report shows no usage (unless another plugin supplied it), keeps its estimate. Under a cost limit, a compaction whose model has no price is refused.

### Grok Build

Install with `hurry-up install --host grok --scope global --yes`, or `--scope project` for one repository. A project install runs only once you trust the folder in Grok (`/hooks-trust` or `grok --trust`). Hurry Up adds its hooks as `~/.grok/hooks/hurry-up.json`, an optional `--mcp` entry in `~/.grok/config.toml`, and both skills in `~/.grok/skills`.

- **Time limits only.** Grok reports token usage once per turn, not for each model request, so an estimated-cost limit can't be enforced. A request that sets one is refused with that explanation. Time limits work normally.
- **The limit reaches the AI with its first tool result.** Grok doesn't let a hook add text before the first model request. You see the announcement as a hook note straight away. The AI gets it, and every later reminder, with the result of its next tool call. An answer that uses no tools finishes before any reminder could matter.
- **Nudge and stop-and-report** — No hook can cancel Grok, so kill mode isn't offered. Stop-and-report refuses further tool work and lets the AI reply.
- **Helpers share the limit.** Helpers started with `spawn_subagent` get their own reminders. After the limit, new helpers, workflows and scheduled turns are refused.
- **A turn Grok starts when background work finishes** continues your request under the same limit. Grok doesn't let a hook block that turn's start, but its tool calls are checked as usual.
- Grok's own side requests (session title, turn summary, compaction) aren't seen by Hurry Up.

### GitHub Copilot CLI

Experimental. Based on upstream documentation, with live verification pending.

Install with `hurry-up install --host copilot --scope global --yes`, or `--scope project` for one repository.

Global installs write `~/.copilot/hooks/hurry-up.json`, optionally register `hurryup-copilot` with `--mcp` in `~/.copilot/mcp-config.json`, and place both skills in `~/.copilot/skills`. Project installs write `.github/hooks/hurry-up.json`, optionally register `hurryup-copilot` with `--mcp` in `.github/mcp.json`, and place both skills in `.github/skills`.

- **Time limits only.** Copilot CLI hooks expose no per-request token usage, so cost limits are unavailable.
- **Delayed reminders** — Command `userPromptSubmitted` hooks drop stdout and `preToolUse` has no `additionalContext` field on allow. The announcement and due reminders reach the model via `postToolUse` / `postToolUseFailure` `additionalContext` or a `preToolUse` denial reason, and `subagentStart` prepends helper guidance to subagent prompts.
- **Nudge and stop-and-report** — No hook can cancel an in-flight request and its descendants, so kill mode isn't offered. Time-floor early-stop checks use `agentStop` (`decision: "block"`, capped at 8 consecutive blocks by Copilot CLI).
- **Helpers share the limit.** Subagents attach via `agentId` and `parentAgentId` (or session identity). An unattached subagent cannot proceed.

### Cursor (Agents Window)

Experimental. Based on upstream documentation, with live verification pending.

Install with `hurry-up install --host cursor --scope global --yes`, or `--scope project` for one repository.

Hurry Up appends its camelCase hooks (`beforeSubmitPrompt`, `preToolUse`, `beforeShellExecution`, `beforeMCPExecution`, `postToolUse`, `postToolUseFailure`, `subagentStart`, `subagentStop`, `stop`, `sessionEnd`) to `~/.cursor/hooks.json` (or `<project>/.cursor/hooks.json` with `"version": 1`) without overwriting existing hooks, optionally registers `hurryup-cursor` in `mcp.json` with `--mcp`, and installs both skills in `skills`.

- **Time limits only.** Hooks expose no per-request token usage, so estimated-cost limits are refused.
- **Delayed reminders** — `preToolUse`, `beforeShellExecution`, and `beforeMCPExecution` enforce policy (`permission: "allow" | "deny"` with `user_message` and `agent_message`). The announcement, reminders, and stuck-loop warnings reach the model via `postToolUse` / `postToolUseFailure` `additional_context`.
- **Nudge and stop-and-report** — Kill mode isn't offered. Time-floor early-stop checks return `followup_message` from `stop` (installed with `loop_limit: 60`), and `beforeSubmitPrompt` continues the same root when that follow-up arrives.
- **Shared with Grok Build.** Cursor Agents Window and Grok Build Terminal UI share one unified driver (`integrations/grok.mjs`). If both `grok` and `cursor` are installed, the Cursor hook ignores Grok Terminal UI payloads so limits are never counted twice.

### Antigravity CLI

Install with `hurry-up install --host antigravity --scope global --yes`, or `--scope project` for one repository. Hurry Up adds its hooks to `~/.gemini/config/hooks.json`, an optional `--mcp` entry to `~/.gemini/config/mcp_config.json`, and both skills in `~/.gemini/config/skills`. A project install uses the same files under `.agents/`.

Local hooks cover local conversations. The `--remote-agent` option runs conversations on the remote agent, where Hurry Up must be installed separately. Antigravity 1.5.30 supports the hooks Hurry Up uses in T3 Code’s Agent Client Protocol (ACP) sessions. Hook coverage for `/btw` is unverified.

- **Time limits only.** Antigravity gives hooks no per-request token usage, so an estimated-cost limit can't be enforced. The AI is told so with each model request, and its tools are refused. A model request already sent cannot be stopped.
- **Hurry Up identifies each turn from the conversation transcript.** Inside T3 Code, your message in T3’s records supplies the limit. The first model request receives the full announcement. Later calls receive a compact clock and any reminders that are due.
- **Nudge and stop-and-report** — Antigravity exposes no acknowledged cancellation handle for a request in flight and its helpers, so kill mode isn't offered. From 1.4.11 its PreInvocation hook can stop a turn before inference.
- **Helpers share the limit.** Helpers started with `invoke_subagent` get their own reminders, from their second model request on. After the limit, new helpers and scheduled work are refused.
- The Antigravity IDE and Antigravity 2.0 read the same `hooks.json` files. Hurry Up ignores conversations in both unsupported apps.
- If a turn ends while a background command still runs, Hurry Up keeps the request under the limit until Antigravity reports it fully idle.

If that never comes (a headless run, `agy -p`, can end with no output after Antigravity refuses a permission it can't ask for), your next request in the conversation ends it. On macOS, you can use `hurry-up recover` after `agy` exits to clear the record.

### T3 Code limits and helpers

[Set up the provider profile first](#inside-t3-code). Hurry Up reads T3's database in read-only mode to identify your own message. Attachments and handoff summaries cannot set limits.

An independent top-level thread can receive an initial limit through `t3_thread_launch` or `t3_thread_send`. A local lead must be human-started, have no active limit or pending question, and pass the sender and delivery checks. On a linked machine, the receiver verifies T3's linked sender metadata and the delivered message. Put an explicit positive shortcut or named phrase on line one. A verified relay can arm an unarmed request once, counting from the original receipt. Relays and helpers cannot answer clarification questions, change limits with `SET` or `EXTEND`, or withdraw them with `OFF`.

A background wake, restart, resumed session or provider switch keeps the original request's limit. Your own reply can answer a pending question. A message after a request on an unsupported CLI starts a new request.

Helpers launched through `delegate_task` share one clock and budget across verified profiles on the same T3 server, including eligible Git worktrees. Codex, Claude Code and Antigravity can share time limits. Any limit that includes spend requires Codex or Claude Code. Use `providerInstanceId` to select a specific profile when more than one is enabled for a driver.

Install Hurry Up in each profile under the same Hurry Up state home. Before sending work to another profile, Hurry Up checks the installed code, hook registrations and provider capabilities. Codex also requires every current Hurry Up hook to be enabled and approved. Use T3's tools to send more work to helpers of the same request. A local `delegate_task` with `isolation: "worktree"` can share the limit within the same Git repository. The target profile needs verified global hooks that the checkout allows. Give concurrent helpers distinct tasks so Hurry Up can match each launch to the recorded checkout and parent attempt. Linked machines, unsupported providers, new threads and nested T3 delegation are refused.

<details>
<summary>Which actions are restricted under a limit?</summary>

- **Work outside the request** — Starting or messaging other threads, answering their questions, forking or merging threads, changing providers and asking T3 to regenerate titles. Reading thread settings remains available.
- **Future work** — Creating, editing or running scheduled tasks, pull request watches, review guides, moving or editing queued messages and promoting messages to steering input.
- **Resuming threads** — Unarchiving, unsettling, unsnoozing, pinning or setting a timed snooze on another thread. Stopping another thread's workflow can also wake it. These checks protect requests paused by usage limits.
- **Remote operations** — Delegation, messages, question answers, configuration changes and actions that may resume work on a linked machine. Unlinking a machine can wake callers. Force-deleting a project also affects its threads.
- **Shell commands** — Starting or messaging T3 from any CLI under a limit is restricted. Examples include `t3 thread start`, `t3 thread send`, `t3 triage`, `t3 connect`, starting the desktop app, server and service commands, updates, credential issuance, pairing and `t3 doctor` without a dry run. Antigravity users should call T3 tools directly because `acp-mcp-call` is blocked.

You can pause an existing scheduled task without other edits, snooze a local thread indefinitely, cancel a task, unpin a thread or mark it unread. Interrupting a thread or cancelling a queued message requires local evidence that no other message is waiting and the thread is this one, its own helper or an independent thread. Archiving and settling follow the same ownership rule, but T3 cancels queued messages.

Hurry Up trims identifiers and checks calls forwarded through T3's `tool_call` proxy too.

</details>

<details>
<summary>Compatibility, background work and busy databases</summary>

- **Versions** — Tested T3 Code releases include 0.1.16, 0.1.2 and 0.1.0. See the [tested builds](../integrations/contracts/t3code.json). Antigravity's agent, tool and stop hooks were checked with 1.5.30. Hurry Up looks for `agy` and `antigravity` on `PATH`, then under `$T3CODE_HOME/tools/antigravity-acp` (default home `~/.t3`).
- **Compatibility** — Untested builds run with a note while the required database fields are readable. Missing fields, unsupported providers and T3 on Windows prevent enforcing a new limit. If a turn cannot be matched, a current limit or pending question stays in place.
- **Server location** — A server launched by `t3 serve` is identified through its record in `~/.t3`. A custom `--base-dir` can make a session appear external, leaving T3 helpers outside the limit.
- **Background work** — T3's title, branch name, commit message and review guide generation is excluded. Idle Claude compaction preserves pending questions and limits.
- **Database busy** — Hurry Up waits briefly, then uses the saved task text to identify a pending helper. In a folder with pending tasks, missing or ambiguous matches can stop a new conversation. Retry after T3 records the helper. The same applies if T3 hasn't recorded an agent-started conversation yet.
- **Helper records** — Up to 16 pending notes are allowed per folder. Each clears when the helper is recognized or on a later update after an hour. If the note cannot be saved, helper launch is refused.

</details>

### Other CLIs that read Claude Code's settings

Some CLIs also run the hooks and MCP servers you set up for Claude Code. By default, Grok Build runs the hooks in `~/.claude/settings.json` (and in a trusted project's `.claude/settings.json`) and starts the MCP servers in `~/.claude.json`. Hurry Up's Claude Code install recognizes Grok's hook input and ignores Grok requests. It keeps no records and lists no tools in Grok.

- **Installed for Claude Code only.** If you write a limit in Grok, a note explains that Grok has no enforcement. It never reaches the AI and blocks nothing. Install for Grok to use it there.
- **Installed for both.** Inside Grok only the Grok installation acts, and inside Claude Code only the Claude Code one. A limit is never counted twice, and the note doesn't appear.
- To stop Grok from loading Claude Code's hooks at all, set `[compat.claude] hooks = false` (and `mcps = false`) in `~/.grok/config.toml`. The `GROK_CLAUDE_HOOKS_ENABLED=false` environment variable does the same for hooks.

Cursor's hook input is also recognized and ignored, without a note.

### Pi

Hurry Up supports plain Pi with one agent per request. Pi has no built-in helper agents.

On Pi 1.0.0 and later, tools that another tool calls (codemode, built-in MCP) are checked against the limit like any tool, and their usage is counted once, with the calling tool.

## Stuck requests

An active request prevents uninstall or replacement. If a terminal closed or a CLI crashed, use `hurry-up status` to inspect the request and preview recovery.

```sh
hurry-up recover --host <cli> --scope <scope> --dry-run
hurry-up recover --host <cli> --scope <scope> --yes
```

Recovery closes a record after a confirmed reboot, after the owning CLI process exits, or after 60 minutes of inactivity with no process of that CLI running. Change the inactivity threshold with `--older-than <minutes>`. Windows supports only the first two checks.

Recovery also removes locks left by exited writers. It leaves unreadable or potentially active records alone. A recovered session cannot continue task work under its former limit.
