<p align="center">
  <a href="https://github.com/slkiser/hurry-up">
    <img src="https://shawnkiser.com/hurry-up/hurry-up-readme-logo.webp" alt="Hurry Up parody: apply directly to agent" width="480" />
  </a>
</p>
<p align="center"><sub>AI-generated parody. Not affiliated with or endorsed by the person shown.</sub></p>
<p align="center">Enforceable deadlines, keep-going runs, and optional estimated spend caps for your coding agent, enforced by native hooks.</p>
<p align="center">
  <a href="./LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/License-MIT-yellow.svg?style=flat-square" /></a>
  <img alt="Node.js 22.16+" src="https://img.shields.io/badge/Node.js-22.16%2B-339933?style=flat-square" />
</p>

## Install

```sh
pnpm dlx hurry-up install
```

Confirm the agents and T3 Code profiles you want to use. See [install options and uninstall instructions](docs/guide.md#cli-options).

**Codex** users should approve Hurry Up in `/hooks` after installation, then start a fresh session.

## Use

Start your prompt with a limit, then write your task below it:

**Deadline (can finish early):**

```text
HURRY UP 30m
Fix the failing checkout tests.
```

**Keep going (works until wrap-up):**

```text
PERSIST 30m
Test the checkout flow and fix edge cases.
```

**Natural language (line 1, or anywhere via the installed skills):**

```text
use hurry up for 30 minutes
Fix the failing checkout tests.
```

- **HURRY UP** sends countdown reminders and blocks tool calls at the limit so the agent wraps up.
- **PERSIST** nudges the agent to keep testing and improving the same task until wrap-up, reserving the final 10% to finish cleanly.
- **Optional spend caps:** Use `HURRY UP $5` or `PERSIST $5` for estimated API cost limits (public API prices only, not subscription quota; calls already in flight can finish over).

Look for confirmation that the limit is active. Send `HURRY UP OFF` to clear it, or use your agent’s Stop button to cancel.

## Supported harnesses

| Harness | Time | Est. spend | Helpers | Kill |
| --- | :---: | :---: | :---: | :---: |
| [T3 Code](docs/guide.md#inside-t3-code) | ✅ | Claude & Codex | [Local only](docs/guide.md#t3-code-limits-and-helpers) | — |
| Claude Code | ✅ | ✅ | ✅ | — |
| Codex CLI | ✅ | ✅ | ✅ | — |
| OpenCode (v1 & v2) | ✅ | ✅ | ✅ | ✅ |
| Pi | ✅ | ✅ | — | ✅ |
| Grok Build | ✅ | — | ✅ | — |
| Antigravity CLI | ✅ | — | ✅ | — |
| Cursor (Agents Window) _(experimental)_ | ✅ | — | ✅ | — |
| GitHub Copilot CLI _(experimental)_ | ✅ | — | ✅ | — |

See [tested versions and harness limitations](docs/guide.md#supported-clis).

## Learn more

The [guide](docs/guide.md) covers [modes](docs/guide.md#modes), [configuration](docs/guide.md#defaults-and-the-clock), [cost estimates](docs/guide.md#estimated-api-cost), and [troubleshooting](docs/guide.md#stuck-requests).

[Contributing](.github/CONTRIBUTING.md) · [MIT license](LICENSE)
