# hurry-up

Give a coding agent enforceable deadlines, keep-going runs, and optional estimated API spend caps via native hooks. Requires Node.js 22.16 or newer.

```sh
pnpm dlx hurry-up install
```

Confirm the detected CLIs and T3 Code Stable or Nightly profiles, or select a subset. The installer reads T3 provider settings without changing them. It installs both skills and the host integration globally. **Stop and report** is the default. Codex users should follow the printed `CODEX_HOME` command, approve the hooks in `/hooks` and start a fresh session.

Claude Code and Codex use direct hooks. If an older marketplace plugin is enabled, follow the printed removal command and install again. OpenCode and Pi use native extensions.

Start a prompt with `HURRY UP 30m` or `PERSIST 30m` on the first line and your task below it (or ask in natural language like `use hurry up for 30 minutes`). **HURRY UP** sends countdown reminders and blocks tool calls at the limit; **PERSIST** nudges the agent to keep testing and improving until wrap-up. Optional estimated API spend caps (such as `HURRY UP $5` or `PERSIST $5`) use public API prices, don’t track subscription quota, and calls already in flight can finish over.

The installer defaults to CLI commands. For a permanent command on PATH, run `pnpm add --global hurry-up`. In an active agent session, use `node ~/.hurry-up/bin/hurry-up.mjs clock` or `node ~/.hurry-up/bin/hurry-up.mjs status --current` even without a global install. Add `--mcp` at install to register the optional read-only clock and status tools on hook hosts.

See the [setup and usage guide](https://github.com/slkiser/hurry-up/blob/main/docs/guide.md). This package runs [`@slkiser/hurry-up`](https://www.npmjs.com/package/@slkiser/hurry-up).
