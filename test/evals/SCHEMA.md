# Tier A offline evaluations

Run `pnpm run test:evals` for both baselines. The suite also runs in bench and all. It uses the existing hook and T3 SQLite fixtures in private, disposable directories. No provider, loopback server, installed agent CLI, live transcript, or shared state directory is needed.

```sh
node test/evals/runner.mjs list
node test/evals/runner.mjs run --case all --baseline legacy --json
node test/evals/runner.mjs run --case all --baseline working --json
node test/evals/runner.mjs run --case lock-contention --report references/lock.json
node test/evals/runner.mjs report --input references/lock.json
```

The default baseline is `working`. A run exits 0 when every check passes, 1 for failed checks, and 2 for invalid arguments, data or execution errors. Use a new output path for each saved report. The report command validates the file against this catalog and prints the failed checks and totals.

## Case format v1

The catalog in `cases/tier-a.json` contains `version: 1` and an ordered `cases` array. Each entry has four required fields.

| Field | Type and meaning |
| --- | --- |
| `id` | Unique lowercase hyphenated case name |
| `fixture` | Key into the local fixture and grader maps |
| `invariants` | Ordered list of unique check names |
| `legacyFailures` | Nonempty subset of those names in the same order, checked exactly on legacy replay |

For delegation retries, `validOptions` accepts a non-null, non-array JSON object whose values are all `string | boolean`. The first call deliberately sends a string instead. Every retry must preserve the task and nonempty request ID.

Each corpus supplies its own local graders and fixture data. Share only symbolic labels, opaque synthetic IDs, status codes, booleans and hashes. Keep message bodies, prompts, paths to histories, credentials and account identifiers out of both formats. Command arrays are normalized tool events and are never executed. The rule grader requires evidence of heavy work, package manager use, review submission, provider switching and a terminal refusal. It takes one command per event, with an explicit `light: true` exemption, `approved: true` for an authorized provider switch, and `denied` for a terminal hook refusal.

## Report format v1

A report has `version: 1`, `tier: "A"`, `baseline` (`working` or `legacy`), integer totals `passed` and `failed`, and an ordered `cases` array. Each row has exactly these fields.

| Field | Type and meaning |
| --- | --- |
| `id` | Case name from the catalog |
| `status` | `passed` if all checks are true, otherwise `failed` |
| `checks` | Object mapping every declared invariant name to a boolean |
| `provider` | Observed status classes in order, empty for cases without a provider script |
| `digest` | Lowercase SHA-256 hex of the canonical JSON object `{id, input, checks, provider}`, with local fixture data as `input` and object keys sorted recursively by UTF-16 code units |

Encode the compact canonical JSON as UTF-8, preserve array order and use JavaScript JSON string escaping. The digest allows comparison with a local fixture without copying the fixture into reports. Reports omit run timestamps and machine-specific identifiers. The provider classes are `gateway`, `high-demand`, `quota-reset`, `stream-disconnect`, `success`, `quota-exhausted` and `unknown`.

## What the replay proves

- Message matching and lifecycle calls exercise real hooks. Legacy injects unrecognized banners and applies active-limit restrictions to ordinary calls. To verify the original regressions independently, run the working cases against product modules from `2452475^` and `7f831fe^`, respectively.
- Provider scripts replay tool outcomes through hooks and T3 continuations. The fixture labels the stored error signatures and checks the reset pause against the receipt’s elapsed and remaining time. Four identical quota failures trigger the loop guard, which must deny the next attempt. Legacy disables that guard in the isolated fixture. The continuation case checks bench child admission and injects a skipped predecessor in legacy.
- The lock case advances the writer wait clock and simulates a file identity change in the opened receipt’s metadata. Legacy continues after refusal.
- Delegation, automation and compliance cases grade tool contracts. Legacy changes the retry identity and task, creates a second child after uncertain delivery, or replays the invalid command sequence. Schedule ownership also runs through the product hook.
