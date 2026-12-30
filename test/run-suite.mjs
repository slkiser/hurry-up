import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { privateDirectory } from '../src/store.mjs';
import { stripT3Markers } from './standalone-env.mjs';

const root = resolve(import.meta.dirname, '..');
const files = names => names.map(name => `test/${name}.test.mjs`);
const core = files(['core', 'store', 'readings', 'acceptance-core', 'acceptance-package']);
const product = new Set([...core, ...files(['acceptance-observations', 'acceptance-transcript'])]);
const bench = new Set(
  files([
    'bench',
    'acceptance-bench',
    'acceptance-import',
    'acceptance-pressure',
    'acceptance-resume',
    'acceptance-review',
    'acceptance-safety',
    'evals'
  ])
);
const archiveChecks = new Set(files(['product-contracts', 'product-evidence']));
const smoke = [...core, ...files(['product-activation', 'product-contracts', 'product-skills'])];

export function getPrePushFiles() {
  return [
    ...smoke,
    ...files([
      'product-chaos-reliability',
      'product-explicit',
      'product-limits',
      'product-runtime',
      'product-shared-skill',
      'product-toml',
      'product-t3code-citations-build-3h'
    ])
  ];
}

export function getWindowsGateFiles() {
  // Requests covers the user's message, ownership, continuation and delegated work across sessions.
  return [...smoke, ...files(['product-installer', 'product-evidence', 'product-t3code-requests'])];
}

export function discoverSuites(names = readdirSync(import.meta.dirname)) {
  const all = names
    .filter(name => name.endsWith('.test.mjs'))
    .sort()
    .map(name => `test/${name}`);
  const suites = {
    all,
    product: [],
    bench: [],
    concurrency: all.filter(file => file.startsWith('test/bench-concurrency')),
    acceptance: all.filter(file => file.startsWith('test/acceptance-')),
    evals: all.filter(file => file === 'test/evals.test.mjs')
  };
  for (const file of all) {
    const isProduct = product.has(file) || file.startsWith('test/product-');
    const isBench = bench.has(file) || file.startsWith('test/bench-');
    if (isProduct && isBench) throw new Error(`Test file belongs to both product and bench: ${file}`);
    if (!isProduct && !isBench) throw new Error(`Unclassified test file: ${file}`);
    (isProduct ? suites.product : suites.bench).push(file);
  }
  return { ...suites, 'pre-push': getPrePushFiles(), 'windows-gate': getWindowsGateFiles() };
}

// Relative work from real GitHub Actions Windows and macOS per-file timings (~1 unit per 10s on
// Windows, or ~1.5s on macOS for newly added files). Discount Pi loops that need locally pinned
// CLIs. New files still run with a unit weight.
const weights = new Map(
  [
    [34, 'product-t3code-providers'],
    [27, 'product-t3code-delegation'],
    [21, 'product-t3code-requests'],
    [16, 'product-t3code-relay'],
    [15, 'product-t3code-tools'],
    [13, 'product-codex-lifecycle'],
    [11, 'product-activation', 'product-installer'],
    [10, 'product-codex-accounting'],
    [9, 'product-codex-commands', 'product-codex-helpers', 'product-install-all'],
    [7, 'product-claude-lifecycle', 'product-transcript'],
    [6, 'product-grok-lifecycle', 'product-opencode2', 'product-run-isolation', 'product-tool-fast-path'],
    [5, 'product-v2-wiring'],
    [4, 'acceptance-transcript', 'product-t3code-isolation', 'product-tool-classes'],
    [
      3,
      'acceptance-observations',
      'product-chaos-reliability',
      'product-pi-semantics',
      'product-question-forms',
      'product-reading',
      'product-recovery'
    ],
    [
      2,
      'acceptance-package',
      'product-copilot',
      'product-cursor',
      'product-integrations',
      'product-observations',
      'product-runtime',
      'product-uninstall-race'
    ]
  ].flatMap(([cost, ...names]) => files(names).map(file => [file, cost]))
);
const weight = file => weights.get(file) ?? 1;
export const getProductShardLoad = productFiles => productFiles.reduce((load, file) => load + weight(file), 0);

export function defaultConcurrency(parallelism = availableParallelism(), limit = 4) {
  return Math.max(1, Math.min(limit, parallelism - 1));
}

export function suiteConcurrency(parallelism = availableParallelism(), { ci = process.env.CI === 'true', limit = 4 } = {}) {
  return ci ? Math.max(1, Math.min(limit, parallelism)) : defaultConcurrency(parallelism, limit);
}

export function orderForParallelExecution(selected) {
  return [...selected].sort((a, b) => weight(b) - weight(a) || (a < b ? -1 : a > b ? 1 : 0));
}

export function getProductShards(count = 3, productFiles = discoverSuites().product) {
  if (!Number.isSafeInteger(count) || count < 1 || count > productFiles.length) throw new Error('Invalid product shard count');
  const shards = Array.from({ length: count }, () => ({ files: [], load: 0 }));
  const nonArchiveFiles = productFiles.filter(file => !archiveChecks.has(file));
  if (count === 3 && nonArchiveFiles.length >= count - 1 && productFiles.some(file => archiveChecks.has(file))) shards[0].load = 6;
  // Assign the longest files first, breaking ties by filename and then shard index.
  for (const file of [...productFiles].sort().sort((a, b) => weight(b) - weight(a))) {
    // Only the first Windows shard packs the archive used by these tests and test:package.
    const shard =
      count === 3 && archiveChecks.has(file)
        ? shards[0]
        : shards.reduce((best, current) => {
            return current.load < best.load ? current : best;
          });
    shard.files.push(file);
    shard.load += weight(file);
  }
  return shards.map(shard => shard.files);
}

export function selectFiles(suite, shard) {
  const suites = discoverSuites();
  if (!Object.hasOwn(suites, suite)) throw new Error(`Unknown suite: ${suite}`);
  if (shard === undefined) return suites[suite];
  if (suite !== 'product' || !/^[1-9]\d*\/[1-9]\d*$/.test(shard)) throw new Error('Use product --shard k/n');
  const [index, count] = shard.split('/').map(Number);
  if (index > count) throw new Error('Shard index exceeds shard count');
  return getProductShards(count, suites.product)[index - 1];
}

function onInterrupt(stop) {
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  return () => {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  };
}

async function run(command, args, options, phase) {
  const child = spawn(command, args, { cwd: root, stdio: phase ? ['ignore', 'pipe', 'pipe'] : 'inherit', ...options });
  if (phase) {
    for (const [input, output] of [
      [child.stdout, process.stdout],
      [child.stderr, process.stderr]
    ]) {
      createInterface({ input, crlfDelay: Infinity }).on('line', line => output.write(`[${phase}] ${line}\n`));
    }
  }
  // A shell's descendants can keep both pipes open even after the shell exits.
  let force;
  const stop = signal => {
    if (!child.pid) return;
    if (!phase) return child.kill(signal);
    try {
      if (process.platform === 'win32') {
        if (child.exitCode === null && child.signalCode === null) {
          const taskkill = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
          execFileSync(taskkill, ['/PID', String(child.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
            timeout: 10000
          });
        }
      } else {
        process.kill(-child.pid, signal);
        if (signal !== 'SIGKILL' && !force) force = setTimeout(() => stop('SIGKILL'), 2000).unref();
      }
    } catch (error) {
      if (error.code !== 'ESRCH') console.warn(`[${phase}] Could not stop process tree: ${error.message}`);
    }
  };
  const unsubscribe = onInterrupt(stop);
  try {
    const [status, signal] = await once(child, 'close');
    if (status !== 0) throw Object.assign(new Error(`${command} stopped with ${signal ?? status}`), { status });
  } finally {
    clearTimeout(force);
    unsubscribe();
  }
}

function runScript(command, env, phase) {
  console.log(`[${phase}] $ ${command}`);
  return run(command, [], { shell: true, detached: process.platform !== 'win32', env }, phase);
}

async function withTempDirectory(prefix, task) {
  const directory = mkdtempSync(prefix);
  let cleanupError;
  try {
    await task(directory);
  } finally {
    try {
      rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
    } catch (error) {
      cleanupError = error;
    }
  }
  // Only a successful task reaches this point. Keep any original gate failures intact.
  if (cleanupError) throw cleanupError;
}

// Only fixed commands enter the shell. Pass the native path through the environment, including for Windows pnpm.cmd.
export async function verify(directory, script = runScript, parallelism = availableParallelism()) {
  const archive = process.platform === 'win32' ? '"%HURRY_UP_PACKED_TARBALL%"' : '"$HURRY_UP_PACKED_TARBALL"';
  const commands = {
    pack: `pnpm pack --config.ignore-scripts=true --out ${archive}`,
    check: 'pnpm run check',
    inventory: 'pnpm run test:inventory',
    // Product tests dominate full verification. Leave a core for the short gates on larger machines.
    ci: `pnpm run test:ci --concurrency=${defaultConcurrency(parallelism, 8)}`,
    package: `pnpm run test:package --archive ${archive}`
  };
  const base = stripT3Markers({ ...process.env });
  // Windows treats differently cased environment keys as the same variable.
  for (const key of Object.keys(base)) {
    if (/^(?:TMPDIR|TMP|TEMP|HURRY_UP_CONFIG_HOME|HURRY_UP_PACKED_TARBALL)$/i.test(key)) delete base[key];
  }
  const failures = new Map();
  const pending = Object.keys(commands);
  const packed = Promise.withResolvers();
  let interrupted;
  async function worker(workspace) {
    while (!interrupted && pending.length) {
      const phase = pending.shift();
      // product-contracts and product-evidence in test:ci read the same archive as test:package.
      const consumer = phase === 'ci' || phase === 'package';
      if (consumer && (!(await packed.promise) || interrupted)) return;
      try {
        const temp = join(workspace, phase);
        const config = privateDirectory(join(temp, 'config'));
        const env = { ...base, TMPDIR: temp, TMP: temp, TEMP: temp, HURRY_UP_CONFIG_HOME: config };
        if (phase === 'pack' || consumer) env.HURRY_UP_PACKED_TARBALL = join(directory, 'hurry-up.tgz');
        await script(commands[phase], env, phase);
      } catch (error) {
        failures.set(phase, error);
      }
      if (phase === 'pack') packed.resolve(!failures.has(phase));
    }
  }
  return withTempDirectory(join(directory, 'v-'), async workspace => {
    const unsubscribe = onInterrupt(signal => {
      interrupted ??= signal;
    });
    try {
      // At most four gates can overlap once the tarball is ready.
      await Promise.all(Array.from({ length: Math.max(1, Math.min(4, parallelism)) }, () => worker(workspace)));
    } finally {
      unsubscribe();
    }
    const failed = Object.keys(commands).filter(phase => failures.has(phase));
    if (failed.length) {
      const errors = failed.map(phase => failures.get(phase));
      const message = failed.map(phase => `[${phase}] ${failures.get(phase).message}`).join('\n');
      throw Object.assign(new AggregateError(errors, message), { status: errors[0].status || 1 });
    }
    if (interrupted) throw new Error(`Verification interrupted by ${interrupted}`);
  });
}

async function main([suite, ...args]) {
  const {
    values: { concurrency, shard, tap }
  } = parseArgs({
    args,
    options: { concurrency: { type: 'string' }, shard: { type: 'string' }, tap: { type: 'string' } }
  });
  if (suite === 'verify' && args.length) throw new Error('verify takes no options');
  return withTempDirectory(join(realpathSync(tmpdir()), 'hurry-up-suite-'), async directory => {
    if (suite === 'verify') return await verify(directory);
    process.env.HURRY_UP_CONFIG_HOME = privateDirectory(join(directory, 'config'));
    const selected = selectFiles(suite, shard);
    if (!selected.length) throw new Error(`Empty suite: ${suite}`);
    const flags = ['--test'];
    const selectedConcurrency = concurrency === undefined ? suiteConcurrency() : concurrency;
    if (!/^[1-9]\d*$/.test(String(selectedConcurrency))) throw new Error('Expected --concurrency=<positive integer>');
    flags.push(`--test-concurrency=${selectedConcurrency}`);
    if (tap !== undefined) {
      if (!tap) throw new Error('Expected --tap=<path>');
      const destination = resolve(tap);
      mkdirSync(dirname(destination), { recursive: true });
      flags.push(
        '--test-reporter=spec',
        '--test-reporter-destination=stdout',
        '--test-reporter=tap',
        `--test-reporter-destination=${destination}`
      );
    }
    const ordered = Number(selectedConcurrency) > 1 ? orderForParallelExecution(selected) : selected;
    await run(process.execPath, [...flags, ...ordered], { env: stripT3Markers({ ...process.env }) });
  });
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    if (!error.status || error instanceof AggregateError) console.error(error.message);
    process.exitCode = error.status || 1;
  }
}
