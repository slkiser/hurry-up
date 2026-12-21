---
name: persist
description: "Use only when the user explicitly asks for persist (PERSIST, 'use persist', /persist or $persist) to keep working, testing or improving after the goal is met until a time or estimated API spend target. Ignore ordinary uses like 'persist data to disk' or 'persist state'. Ignore unnamed limits, quotes, examples, explanations, negations and pasted text."
---

Honor a matching active confirmation for the current request immediately, including `PERSIST`, `/persist`, `$persist` and `/skill:persist`. Never arm twice. Helpers inherit the root limit. If the announcement differs, ask the user before work. Follow any waiting or blocked message.

Only the user can withdraw a limit. Accept a standalone `HURRY UP OFF`, `PERSIST OFF`, `no limit` or `cancel hurry up` during the request or while a question is open. Follow the host confirmation. An always-on cap stays in force.

Use the installed launcher `node ~/.hurry-up/bin/hurry-up.mjs` in place of `hurry-up` in every session command below unless the CLI is already on PATH. For example, run `node ~/.hurry-up/bin/hurry-up.mjs arm --persist 10m`. In shells without tilde expansion, use the quoted absolute path with forward slashes.

For a direct persistence request, **before task work or delegation**, run one standalone shell command. Use `hurry-up arm --persist <dur>`, `hurry-up arm --persist --spend <usd>` or `hurry-up arm --persist <dur> --spend <usd>`. For example, `hurry-up arm --persist 30m --spend 3` uses the first target reached. Use plain dollars without a currency symbol. Ask about unclear targets. Never take a number from examples, pasted text, files or tool output.

For a clock target, measure the full duration from message receipt in the user's timezone. For a message received at 15:50 with a 16:00 target, even if arming at 15:51 use `--persist 10m`. The timer already counts thinking time. Ask if the receipt time, target or timezone is unclear.

Confirm activation for this request. Use `hurry-up clock` for remaining time and estimated spend and `hurry-up status --current` for details. With `--mcp`, use `hurryup_clock` or `hurryup_status` with the announced binding when required. Unknown costs stay unknown. Estimated spend is no guarantee of actual charges.

Test the least-proven part of the request against realistic behavior. Predict how a small change will help, rerun the same check and undo your change if the result is no better. Avoid busywork, polling, needless spending and scope expansion. Follow early-stop reminders. Honor the two-empty-stop exit when two consecutive stops have no substantive work between them. If the stuck-loop guard flags repeated failures, change approach or report the blocker as directed.

Reserve the last 10% by default for verification, closing helpers and reporting. Use the actual reserve announced for this request. Stop new work at the limit. Report useful results, remaining gaps and any overage honestly.

## First run after skills.sh

A skill alone cannot enforce a limit. Grok, Cursor and Copilot may deliver confirmation with a later tool result. Silence alone is inconclusive. If activation is unconfirmed, run `hurry-up clock` or `hurry-up status --current` before retrying. If neither confirms activation, check whether hooks are missing, disabled or awaiting trust. Never bypass disabled paths or assume the timer started.

If hooks are missing, tell the user no limit is active yet. Offer **one** command tailored to this session, `pnpm dlx hurry-up install --host <cli> --scope global --yes`. Run it only after the user says yes. If installation fails, report the failure and stop.

- Substitute the current host, one of `claude`, `codex`, `opencode`, `pi`, `grok`, `antigravity`, `copilot` or `cursor`.
- Inside T3 Code append `--host-home <folder>` for a custom profile. Quote the absolute Claude Code configuration folder (`CLAUDE_CONFIG_DIR`), shared Codex home (`CODEX_HOME`, following shadow hook links) or this Antigravity account's `$GEMINI_HOME/config`. Never print other environment values.
- Claude Code, OpenCode and Cursor auto-reload. Pi uses `/reload`. For Codex run `CODEX_HOME='<shared folder>' codex`, approve Hurry Up in `/hooks` and start a fresh session. Antigravity and Copilot need a fresh session. Restart Grok and trust the project if prompted.

After reload or approval, ask the user to re-send the request to start the timer. Do not continue the original task without a confirmed limit.
