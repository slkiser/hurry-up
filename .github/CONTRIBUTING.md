# Contributing to Hurry Up

Thanks for helping. Bug reports, feature requests and pull requests are all welcome.

## Run the tests

The published CLI needs Node 22.16 or newer. For development, Vite+ 1.11.1 requires Node `^22.18.0 || ^24.11.0 || >=26.0.0`. You also need Git 2.32+ and pnpm 11.29.1. The product tests need no API key, account or Docker.

Use standalone pnpm 11.29.1 or run `vp install --frozen-lockfile --ignore-scripts` with Vite+ to use the pnpm version pinned in `package.json`. If you prefer Corepack, run `corepack enable` and `corepack install --global pnpm@11.29.1`. Node 22 and 24 include Corepack. Node 25 and later, including Node 26, require a separate Corepack installation.

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm run test:ci                # full product suite, two files at a time
pnpm run test:package           # checks the packed package
```

Every `test/*.test.mjs` file belongs to exactly one suite. Use the `product-` or `bench-` prefix for new tests,
or list the filename in `test/run-suite.mjs`.

- **Product** (`pnpm test`, `pnpm run test:product`, `pnpm run test:ci`) covers the installer, hooks and extensions,
  store, reading, evidence import and packaging.
- **Bench** (`pnpm run test:bench`) checks the benchmark harness and its acceptance criteria offline.
  Live benchmarks use macOS (`sandbox-exec`), pinned CLIs, and Python and Docker for task evaluators.

`pnpm run test:all` runs both suites.

### Concurrency and performance inventory

`pnpm run test:concurrency` runs the four deterministic Tier 1–4 files. The suite covers virtual-clock traces, adapter
contracts, pairwise and targeted three-way isolation, multiprocess races, crash recovery and capacity assertions.
`pnpm run bench:concurrency` prints the 16-cell capacity measurements as JSON. `pnpm test:bench` includes the same files
through the `bench-` prefix. The inventory and command details are in [`docs/concurrency.md`](../docs/concurrency.md).

Some tests drive real Pi, Grok Build and Antigravity CLI agent loops with a scripted model. They run when the pinned copies exist locally. On macOS, the kernel confines Grok Build and Antigravity to a local fake model, so neither needs a provider account. Install the pinned copies into the git-ignored `.bench-local/cli/` folder with the command below. Antigravity's installer serves only its latest build, so supply pinned Antigravity binaries separately under `agy/<version>/antigravity`.

```sh
node test/acceptance/install-bench-clis.mjs --allow-downloads
```

### Continuous integration

- Check runs formatting and lint once on Linux with Node 24. Branch pushes and pull requests stop there for additions
  or edits limited to `docs/`, the project README, a non-empty license, the root changelog, and the
  contributing and security guides. Windows-incompatible characters or trailing dots or spaces in documentation paths
  trigger the matrix. The `full-windows` label overrides this shortcut.
- Linux and macOS run the full product suite on Node 22, 24 and 26 for pushes, schedules, manual runs and pull requests
  labeled `full-windows`. Other pull requests use representative Node 24 coverage on both operating systems. They also
  run a fast Windows gate on Node 24, including installer and package checks.
- Code pushes to `main` run the Node 24 Windows gate. The `full-windows` pull request label selects the full Windows suite, as do
  weekly runs and manual runs with `full_matrix` enabled. Rapid code pushes to `main` cancel superseded matrix jobs.
  Docs-only pushes leave active code runs alone. Each full-matrix Node version uses three parallel shards. Shard 1 packs
  once for archive exclusions, build identity and disposable installation. Windows support is still unverified (see the guide).
- The offline bench runs on Node 24. Pull requests run it on Linux when paths in the workflow filter change, including
  the CLI, product code, bench and acceptance tests. Other triggers run it on macOS.

## Vite+ formatting, lint and hooks

`vite.config.mjs` configures the project-local Vite+ tools for plain JavaScript. Tests use `node --test`.

`pnpm check` runs strict type checks on modules marked `// @ts-check` in `src/` and `installer/`. Use JSDoc for parameter and return types. Vite+ reads `tsconfig.json` and emits no files. The CLI runs directly under Node.

```sh
pnpm format                    # format supported files
pnpm lint                      # lint JavaScript
pnpm check                     # check formatting, lint and JSDoc types without changing files
pnpm verify:fast               # check, focused product tests and installed CLI inventory
pnpm verify                    # check, product tests, package tests and installed CLI inventory
```

`pnpm-workspace.yaml` blocks exotic transitive dependencies and requires registry packages to be at least one day old,
including packages with missing publication times. The `vite` alias and override use Vite+'s matching core version.

`pnpm run hooks:install` runs `vp config --no-agent --hooks-dir .github/hooks`; no install runs it on its own, so
installing Hurry Up from GitHub never downloads Vite+ or sets up Git hooks. The pre-commit hook runs `vp staged` to
format and lint staged files and restage fixes, with Vite+'s default backup and rollback for partial staging and failures.
The pre-push hook runs `pnpm verify:fast`. If the optional `vmtest` command is installed and its `hurry-up.toml`
profile exists under `${XDG_CONFIG_HOME:-$HOME/.config}/vmtest/`, the hook offloads that verification to `vmtest`.
Set `HURRY_UP_PREPUSH_LOCAL=1` to force local execution.
Run `pnpm verify` for full local product verification. It packs once with
`pnpm pack --config.ignore-scripts=true` and uses the same archive for product and package checks. The package allowlist
excludes the Vite+ and TypeScript configs, workspace file and hooks.

Linked worktrees share Git configuration. Vite+ uses the relative `.github/hooks/_` path, so dependencies must be installed
in each worktree before its hooks can run. Use `pnpm install --frozen-lockfile --ignore-scripts` to install dependencies
without changing the shared hook setup. Hook activation is a clone-wide maintainer action:

```sh
pnpm run hooks:install
pnpm exec vp hooks status --hooks-dir .github/hooks
```

A successful install alone does not prove hooks are active: a repeated frozen install can skip lifecycle work. Vite+
preserves an existing `core.hooksPath` that points elsewhere; inspect that setting before changing it. `VP_GIT_HOOKS=0`
skips Vite+ hook installation or execution for one command.

## Report a bug

Please include:

- the CLI and its version (for example `claude --version`) and the Hurry Up version;
- the install command you used (`--host`, `--scope`, `--activation`, `--mode`);
- what you typed, what you expected, and what happened;
- the output of `hurry-up status --host <cli> --scope <scope> --json`.

Never paste API keys, private prompts, full transcripts or company code. If you ran the test bench, its `report.json` is designed to be shareable: it keeps hashes and timings, not prompts or credentials.

## Change the code

- Add a test that fails before your fix and passes after it. Bug fixes without a regression test are hard to accept.
- Keep the style of the surrounding code.
- Hurry Up runs untested CLI versions with an informational note. Refuse a request only when information Hurry Up needs has changed or is unavailable. To add a tested version, inspect its hook and transcript interfaces, update the matching file in `integrations/contracts/` and explain what you checked in the pull request.
- Do not weaken safety checks to make a test pass.

## Test with a real model

The bench in `bench/` runs Claude Code, Codex, OpenCode, plain Pi and Grok Build against a real model through your own provider account. Pi runs single-agent tasks only. The native bench requires your approval of an exact plan before sending requests. Keep profiles, credentials and results in the git-ignored `.bench-local/` folder. Start with `node bench/native.mjs doctor --inventory` and copy `bench/profile.example.json` for your own profile.

Cells with a cost limit (the `functional` suite) need prepared prices: run `node bench/native.mjs tasks prices --profile <profile> --allow-downloads` (or `--catalog <models.dev api.json>` for a file you already downloaded) before planning. It checks each route's `modelsDev` identity with Hurry Up's own pricing rules, keeps the exact catalog, and the plan output lists the price every route will use; a functional plan without it is blocked with `price-preparation-required`. Profiles that share one `taskStore` but differ in routes should each set their own `priceStore` directory. Add `--constraints cost` for cost-only cells (no time limit; measured spend is checked against a per-mode overrun bound) and `--cases functional,currency` for a cell that states its limit in euros, which Hurry Up must question before any work. A cost-only cell takes the task's statement plus a sentence asking for thorough work; `--workload-file <file>` puts that file's text in its place (plain task text that states no limit, amount or time), for a host whose cell needs the task to cost more than the default makes it.

### All bench CLIs and their state live in .bench-local; nothing global

- The bench runs only the pinned copies that `install-bench-clis.mjs` puts in `.bench-local/cli/`, never a CLI found on your PATH. A missing copy is reported as missing. A plan that would send real model requests is blocked (`cli-outside-bench-local`) when the profile names a CLI outside `.bench-local`.
- Each run gets a throwaway home, including the XDG folders and CLI settings such as `CODEX_HOME` and `CLAUDE_CONFIG_DIR`. Your own `~/.claude`, `~/.codex`, `~/.pi` and similar folders stay private.
- Setup downloads stay there too, including pnpm's store and cache.
- Install Node.js, pnpm, git and uv for the bench and its Python test tasks.

### T3 Code

On macOS with Apple silicon, `bench/apps.mjs` checks Hurry Up inside T3 Code 0.1.2.

```sh
node bench/apps.mjs install
node bench/apps.mjs run t3 --profile <profile.json> [--host claude|codex] [--keep]
```

- `install` downloads the pinned T3 Code app into `.bench-local/apps/` and verifies its SHA-256 checksum. Runs use the pinned CLI copies from `install-bench-clis.mjs`.
- A run sends real model requests right away, with no plan to approve: one short request, through the profile's route for the CLI (a `messages` route for Claude Code, `responses` for Codex), with the credential from the variable the route names.
- The T3 check starts the CLI in a throwaway home with a four-minute limit. It verifies the CLI finished without an error, the agent received the limit, Hurry Up refused a handoff, no other agent started and the bug was fixed.
- Everything a run writes stays in `.bench-local/apps-runs/`, and is removed at the end unless you pass `--keep`.
- The T3 run starts T3's server from the app, without its window, with both CLIs set to the bench's copies in the throwaway home. For Codex, it approves Hurry Up's hooks there, as `/hooks` in Codex does.

## Maintainer-only release steps

The release privacy scan (`test/acceptance/privacy.mjs`) needs the maintainer's private reference file and is not expected to run for contributors.
