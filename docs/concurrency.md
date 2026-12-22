# Concurrency tests and benchmarks

Use `pnpm test:concurrency` to check isolation offline. Use `pnpm run bench:concurrency` to measure how concurrent
requests affect hook latency. Both commands work with synthetic requests and private, disposable state. Neither calls
a model or requires a native CLI.

## What runs

| Tier | File in `test/` | Workload |
| --- | --- | --- |
| 1 | `bench-concurrency-simulator.test.mjs` | 30 fixed, 200 seeded and 240 exhaustive schedules |
| 2 | `bench-concurrency-adapters.test.mjs` | 9 adapters × 6 checks and 2 T3 schema fixtures |
| 3 | `bench-concurrency-matrix.test.mjs` | 42 pairwise and 12 three-way cases |
| 4 | `bench-concurrency.test.mjs` | 8 process races, a capacity boundary, grid checks and a warm hook sample |

**Tier 1** runs two requests with their own virtual clocks and nested helpers. The requests reuse native turn,
participant, event and activity names. Each request must produce the same decisions, accounting, stored effects and
final state as a run in isolation. The simulator tries every order that preserves each actor's three steps for
12 pairs of scripts. The daily scheduled suite runs 2,000 seeded traces. Reproduce a reported seed by running the
same suite with the larger range.

```sh
HURRYUP_CONCURRENCY_NIGHTLY=1 node --test test/bench-concurrency-simulator.test.mjs
```

**Tier 2** drives the prompt and tool callbacks of Codex, Claude Code, OpenCode 1 and 2, Pi, Grok Build,
Antigravity, Copilot and Cursor. A fresh controller checks identity, parentage, accounting, expiry, completion and
stale cancellation. Synthetic T3 Code databases exercise the 0.1.8 nightly and 0.1.16 schemas.

**Tier 3** chooses cases that cover every feasible pair of settings across harness combination, checkout, installed
profile, policy, time or cost limit, helper depth, lifecycle event, database delay and duplicate or stale delivery.
Different hosts require separate profiles. Three-way cases put two T3 threads and a standalone session in the
same checkout and profile. Withdrawing, expiring, finishing, resuming, revising or attempting a foreign cancellation
must leave peers' receipts and helper ownership intact.

**Tier 4** starts real Node processes at a shared barrier. Writers race for the directory lock and individual run
locks. Recovery must reject a live owner, preserve the last committed state after a forced exit and allow a new write
after explicit recovery. Other races cover independent progress, conflicting prompts, duplicate events and competing
claims on one helper. A separate boundary test fills one request's 256 participant slots and checks that another
request can still accept a helper.

## Capacity measurements

Run the full grid separately from the offline test suite. The command writes JSON to standard output and progress to
standard error. In a checkout with the ignored `references/` directory, save a run with

```sh
mkdir -p references
pnpm run bench:concurrency > references/capacity.json
```

Each cell uses 1, 4, 16 or 32 concurrent roots, 0 or 4 attached helpers per root, and 100 or 5,000 stored events
per receipt. Each root has one process with an already loaded controller and binding. The worker runs three real
Claude Code `PreToolUse` callbacks. The helpers contribute state size and do not issue extra calls. The supervisor
checks every decision in the persisted receipt. A denial, missing write or failed worker fails the command.

- `hookMs` reports nearest-rank p50, p95, p99 and maximum latency in milliseconds. The p99 is the slowest sample for
  cells with fewer than 100 observations. `overBudget` counts calls at or above the seven-second command-hook budget.
- `lockWaitMs` includes retry delays from the first busy lock attempt to acquisition or the final busy attempt.
  `writerWaitMs` and `observationWaitMs` separate state writes from diagnostic logging. The report includes retries and
  best-effort observation timeouts.
- `hooksPerSecond` uses wall time from barrier release through worker exit. `receiptBytes` totals the stored receipts
  after the calls. The grid has 636 measured calls in all.

Compare runs on the same machine and filesystem. Timings exclude CLI startup, process creation, fixture setup and
the separate command-line watchdog. A slow hook can still persist its decision during this measurement. Check
`overBudget` and tail latency before drawing conclusions about interactive use.

## Test inventory

`pnpm test:inventory` lists the files in each suite, current CLI pins, native availability, supported scenarios and
the capacity grid size. The product and bench suites partition the test files. Acceptance and concurrency are
overlapping selections. The inventory command validates the listing without running the listed tests.

| Command | Coverage |
| --- | --- |
| `pnpm run check` | Formatting, lint and types |
| `pnpm test:product` or `pnpm test` | Engine, storage, installer, adapters, ownership and evidence |
| `pnpm test:ci` | Product tests with bounded concurrency and a TAP report |
| `pnpm test:bench` | Offline benchmark machinery including all four concurrency files |
| `pnpm test:all` | Product and bench together |
| `pnpm test:acceptance` | Acceptance tests from both suites |
| `pnpm test:package` | Archive, privacy and disposable installation checks |
| `pnpm test:inventory` | Traffic-free suite and native availability report |
| `pnpm test:installed` | Installed Codex hooks with synthetic input |
| `pnpm test:archive-installed` | Offline package installation and registered hooks |
| `pnpm test:clean-offline` | Clean copy with a cached, frozen offline install |

The standard verification sequence runs `pnpm run check`, `pnpm test:product`, `pnpm test:bench`, `pnpm test:package`
and `pnpm test:inventory`. `pnpm verify` covers the product, package and inventory gates. Run the bench suite explicitly
for benchmark changes.

## Native benchmark inventory

`node bench/native.mjs doctor --inventory --json` checks pinned CLI availability with no provider probes.
Exit 2 indicates an unavailable or failed inspection. The inventory check can pass with unavailable binaries.
The report distinguishes absent executables, failed inspections, skipped native verification and unsupported
late settlement. There are nine host and topology rows across five CLIs. Pi supports single-agent runs only.

| Native plan suite | Purpose |
| --- | --- |
| `smoke` | Lightweight baseline, under-limit, over-limit and reference cases |
| `pressure` | Held-out task evaluation under load |
| `benchmark` | Pinned SWE-bench baseline and time-budget comparison |
| `functional` | Product enforcement under time and cost constraints |

Calibration is a plan purpose. The separate T3 application runner in `bench/apps.mjs` requires macOS and a
configured provider. The offline functional regressions in `test/bench-offline-functional.test.mjs` use recorded
shapes and local fixtures. Late settlement has offline coverage and no supported live host.

Use `node test/acceptance/install-bench-clis.mjs --only=codex --allow-downloads` to install a pinned copy in
`.bench-local/cli/`. Omit the download flag for an offline install. The default OpenCode plan uses the 1.x driver.
The `opencode2` copy exercises the 2.x plugin. Grok Build requires a recorded platform checksum.
Conditional tests report skips for unavailable copies and macOS-only confinement.

To run an installed CLI against the scripted loopback provider, supply an absolute package archive and an empty
output directory under `.bench-local/`. Prepare the archive and dependencies first.

```sh
node test/acceptance/plan-run-fixture.mjs --archive "$ARCHIVE" --output "$OUTPUT" --hosts codex --topologies single
```

For a real provider, configure a private profile using `bench/profile.example.json` and follow the
[preparation instructions](../.github/CONTRIBUTING.md#test-with-a-real-model). Inspect the plan and its blockers before
approving the printed digest. Only the final command below authorizes model traffic.

```sh
node bench/native.mjs doctor --profile "$PROFILE" --json
node bench/native.mjs plan --profile "$PROFILE" --suite smoke --output "$PLAN" --json
node bench/native.mjs run --plan "$PLAN" --approve "$DIGEST" --allow-provider-traffic
```
