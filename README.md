<p align="center">
  <a href="https://github.com/slkiser/hurry-up">
    <img src="https://shawnkiser.com/hurry-up/hurry-up-readme-logo.webp" alt="Hurry Up parody: apply directly to agent" width="480" />
  </a>
</p>
<p align="center"><sub>AI-generated parody. Not affiliated with or endorsed by the person shown.</sub></p>
<p align="center">Deadlines, estimated spend caps, and keep-going runs for your coding agent, enforced by hooks.</p>
<p align="center">
  <a href="./LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/License-MIT-yellow.svg?style=flat-square" /></a>
  <img alt="Node.js 22.16+" src="https://img.shields.io/badge/Node.js-22.16%2B-339933?style=flat-square" />
</p>

---

## Install

Requires Node.js `22.16+`.

```sh
pnpm dlx hurry-up install
```

The installer detects your coding agents and T3 Code profiles (Claude Code, Codex, and Antigravity), shows what it found, and sets up hooks plus both skills (`hurry-up` and `persist`) after one confirmation.

In Codex, run `/hooks` after installing to approve Hurry Up's hooks, then start a fresh session.

**Install via `skills.sh`:**

```sh
pnpm dlx skills add slkiser/hurry-up
```

This installs both skills (`hurry-up` and `persist`). Skills alone cannot enforce limits, so on your first run the agent notices hooks are missing, offers the exact install command for your setup, and runs it after you say yes.

<details>
<summary>Non-interactive install, opt-in MCP tools, global CLI, and uninstall</summary>

Install for every detected agent and T3 Code profile without prompts:

```sh
pnpm dlx hurry-up install --host all --scope global --yes
```

Also register Hurry Up's optional read-only MCP tools (`hurryup_clock` and `hurryup_status`):

```sh
pnpm dlx hurry-up install --host all --scope global --mcp --yes
```

Install the `hurry-up` command globally:

```sh
pnpm add --global hurry-up
```

Install or uninstall for a specific agent (for example Claude Code):

```sh
hurry-up install --host claude --scope global --yes
hurry-up uninstall --host claude --scope global --yes
```

See [all CLI options](docs/guide.md#cli-options) and [T3 Code setup](docs/guide.md#inside-t3-code).

</details>

## Try it

Hurry Up gives you two skills backed by the same hook engine:

**`hurry-up`** sets a deadline or estimated spend cap (stopping early when done is great):

```text
/hurry-up fix the failing tests in 10 minutes
Use hurry-up so this refactor stays under $2.
```

**`persist`** tells the agent that once it meets your original goals, it should keep testing, checking, and improving toward a time or estimated spend target:

```text
/persist test the checkout flow and fix real bugs for 30 minutes
Use persist to keep improving test coverage until $2 of API spend.
```

Invoke a skill directly (`/hurry-up` / `/persist`, `$hurry-up` / `$persist` in Codex and T3 Code, `/skill:hurry-up` in Pi, `@hurry-up` in OpenCode v2), or name `hurry-up` / `persist` in plain English and let the agent decide to invoke it and lock the limit via Hurry Up's CLI.

Want instant hook enforcement before the agent even starts thinking? Put a short command on line 1 (everything below line 1 is untouched task text and can never misfire):

```text
HURRY UP 10m
Fix the failing tests.
```

```text
PERSIST 30m $2
Test the checkout flow and keep fixing anything broken.
```

Hit your agent's Stop button any time to cancel a run, or send `HURRY UP OFF` to remove the limit without interrupting. See [usage details](docs/guide.md#use).

## What you get

- **Deadlines and caps (`hurry-up`).** Set a time limit, estimated API spend cap, or both (`10m $2`). Once armed, the timer counts from when you sent your prompt and stays locked.
- **Keep-going runs (`persist`).** Keeps testing and improving until 90% of your time or spend target, reserving 10% to wrap up. Two empty stop attempts end the run cleanly instead of looping.
- **Estimated API spend.** Estimates spend from public API prices on Claude Code, Codex, OpenCode, and Pi. Actual bills can differ, in-flight requests can finish over, and subscription quota isn't tracked.
- **Shared limits and loop guard.** Helpers and continuations share the same limit, and four identical failing tool calls in a row trigger a stuck-loop check.

## What happens at the limit

| Mode | What happens | How to select |
| --- | --- | --- |
| **Stop and report** (default) | Blocks further task work and lets the agent write a final report. | Default (`--mode stop-and-report`) |
| **Nudge** | Reminds the agent to wrap up and blocks new helpers while letting current tools finish. | `--mode nudge` or `nudge` on line 1 |
| **Kill** | Requests cancellation of the agent and its helpers. You may get no final reply. OpenCode and Pi only. | `--mode kill` or `kill` on line 1 |

## Supported agent harnesses and harness orchestrators

| Harness or orchestrator | Time | Estimated spend | Shared limits with helpers | Kill |
| --- | :---: | :---: | :---: | :---: |
| [T3 Code](docs/guide.md#inside-t3-code) (orchestrator for Claude Code, Codex, and Antigravity) | ✅ | Claude Code and Codex | ✅¹ | No |
| OpenCode (v1 & v2) | ✅ | ✅ | ✅ | ✅ |
| Claude Code | ✅ | ✅ | ✅ | No |
| Codex | ✅ | ✅ | ✅ | No |
| Pi | ✅ | ✅ | Single agent | ✅ |
| Grok Build | ✅ | No | ✅ | No |
| Antigravity CLI | ✅ | No | ✅ | No |
| Cursor (Agents Window)² | ✅ | No | ✅ | No |
| GitHub Copilot CLI² | ✅ | No | ✅ | No |

¹ In T3 Code, child helpers share the limit when they run on the same machine, provider (for example Codex to Codex), and project folder (not separate Git worktrees or remote machines). Helpers outside that scope are blocked so work cannot bypass your limit. See [T3 Code limits and helpers](docs/guide.md#t3-code-limits-and-helpers).

² Cursor and Copilot CLI support follows upstream documentation and hasn't been live-tested. The installer displays `UNTESTED CLI VERSION`. Copilot CLI allows up to eight consecutive stop reminders.

See [tested versions and per-agent notes](docs/guide.md#supported-clis).

## Defaults & troubleshooting

Set personal defaults (or opt specific folders out completely with `disabledPaths`) in `~/.hurry-up/config.json`. Override defaults per repo in `.hurry-up.json`. See [Defaults and the clock](docs/guide.md#defaults-and-the-clock).

| Problem | Fix |
| --- | --- |
| Codex ignores limits after an install or update | Run `/hooks` in Codex (with the matching `CODEX_HOME` for T3 profiles), approve Hurry Up, and start a fresh session. |
| Want native MCP clock/status tools instead of CLI commands | Re-run the installer with `--mcp`. |
| Hurry Up refuses a spend limit on a custom API proxy | Install with `--price-as <provider>`. See [estimated API cost](docs/guide.md#estimated-api-cost). |
| A request stays active after a crash | Run `hurry-up recover`. See [stuck requests](docs/guide.md#stuck-requests). |

## Reference

[Installer](docs/guide.md#installer) · [T3 Code](docs/guide.md#inside-t3-code) · [Use](docs/guide.md#use) · [Persistent runs](docs/guide.md#persistent-mode-styled-runs) · [Modes](docs/guide.md#modes) · [Estimated cost](docs/guide.md#estimated-api-cost) · [Tested versions](docs/guide.md#supported-clis) · [Contributing](CONTRIBUTING.md)

Early preview. MIT licensed.
