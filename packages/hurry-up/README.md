# hurry-up

Give a coding agent a deadline or estimated API spend cap with **hurry-up**. Use **persist** to keep testing and improving toward a time or spend target. Requires Node.js 22.16 or newer.

```sh
pnpm dlx hurry-up install
```

Confirm the detected CLIs and T3 Code Stable or Nightly profiles, or select a subset. The installer reads T3 provider settings without changing them. It installs both skills and the host integration globally. **Stop and report** is the default. Codex users should follow the printed `CODEX_HOME` command, approve the hooks in `/hooks` and start a fresh session.

Claude Code and Codex use direct hooks. If an older marketplace plugin is enabled, follow the printed removal command and install again. OpenCode and Pi use native extensions.

Put `HURRY UP 30m`, `PERSIST $5`, or `use hurry up for 30 minutes` on the first line and your task on the next. Look for confirmation that the limit is active. Dollar limits use estimated public API prices. They don’t track subscription quota, and calls already in flight can finish over the limit.

The installer defaults to CLI commands. For a permanent command on PATH, run `pnpm add --global hurry-up`. In an active agent session, use `node ~/.hurry-up/bin/hurry-up.mjs clock` or `node ~/.hurry-up/bin/hurry-up.mjs status --current` even without a global install. Add `--mcp` at install to register the optional read-only clock and status tools on hook hosts.

See the [setup and usage guide](https://github.com/slkiser/hurry-up/blob/main/docs/guide.md). This package runs [`@slkiser/hurry-up`](https://www.npmjs.com/package/@slkiser/hurry-up).
