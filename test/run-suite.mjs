import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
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
    'acceptance-safety'
  ])
);
const archiveChecks = new Set(files(['product-contracts', 'product-evidence']));
const smoke = [...core, ...files(['product-activation', 'product-contracts', 'product-skills'])];

export function getPrePushFiles() {
  return [
    ...smoke,
    ...files([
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
    acceptance: all.filter(file => file.startsWith('test/acceptance-'))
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

// Approximate relative work from per-file macOS timings and counts of private directories (PowerShell on
// Windows). Discount Pi loops that need locally pinned CLIs. New files still run with a unit weight.
const weights = new Map(
  [
    [20, 'product-installer', 'product-t3code-tools'],
    [19, 'product-t3code-requests'],
    [17, 'product-codex-helpers'],
    [16, 'product-t3code-delegation'],
    [14, 'product-codex-accounting'],
    [11, 'product-transcript', 'product-codex-lifecycle'],
    [10, 'product-claude-lifecycle'],
    [8, 'product-pi-semantics', 'product-question-forms'],
    [7, 'product-activation', 'product-coexist', 'product-opencode2', 'product-reading', 'product-v2-wiring'],
    [16, 'product-codex-commands'],
    [6, 'product-tool-classes'],
    [5, 'product-grok-lifecycle', 'product-integrations', 'product-recovery'],
    [4, 'acceptance-observations', 'product-copilot', 'product-install-all'],
    [3, 'acceptance-transcript', 'product-host-version', 'product-observations', 'product-runtime', 'product-skills'],
    [
      2,
      'core',
      'product-antigravity',
      'product-cursor',
      'product-diagnostics',
      'product-foreign-host',
      'product-limits',
      'product-opencode-side-requests',
      'product-shared-skill',
      'product-uninstall-race'
    ]
  ].flatMap(([cost, ...names]) => files(names).map(file => [file, cost]))
);
const weight = file => weights.get(file) ?? 1;
const heavyProductFile = file =>
  /product-(?:codex-(?:accounting|commands|helpers|lifecycle)|t3code-(?:requests|tools|delegation)|claude-lifecycle|installer)\.test\.mjs$/.test(
    file
  );

export function defaultConcurrency(parallelism = availableParallelism()) {
  return Math.max(1, Math.min(4, parallelism - 1));
}

export function getProductShards(count = 3, productFiles = discoverSuites().product) {
  if (!Number.isSafeInteger(count) || count < 1 || count > productFiles.length) throw new Error('Invalid product shard count');
  const shards = Array.from({ length: count }, () => ({ files: [], load: 0, heavy: 0 }));
  if (count === 3) shards[0].load = 12;
  // Assign the longest files first, breaking ties by filename and then shard index.
  for (const file of [...productFiles].sort().sort((a, b) => weight(b) - weight(a))) {
    // Only the first Windows shard packs the archive used by these tests and test:package.
    const shard =
      count === 3 && archiveChecks.has(file)
        ? shards[0]
        : shards.reduce((best, current) => {
            if (heavyProductFile(file) && current.heavy !== best.heavy) return current.heavy < best.heavy ? current : best;
            return current.load < best.load ? current : best;
          });
    shard.files.push(file);
    shard.load += weight(file);
    if (heavyProductFile(file)) shard.heavy++;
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

async function run(command, args, options) {
  const child = spawn(command, args, { cwd: root, stdio: 'inherit', ...options });
  const stop = signal => child.kill(signal);
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    const [status, signal] = await once(child, 'exit');
    if (status !== 0) throw Object.assign(new Error(`${command} stopped with ${signal ?? status}`), { status });
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

function runScript(command, env) {
  console.log(`$ ${command}`);
  return run(command, [], { shell: true, env });
}

// Only fixed commands enter the shell. Pass the native path through the environment, including for Windows pnpm.cmd.
export async function verify(directory, script = runScript) {
  const archive = process.platform === 'win32' ? '"%HURRY_UP_PACKED_TARBALL%"' : '"$HURRY_UP_PACKED_TARBALL"';
  const env = stripT3Markers({ ...process.env, HURRY_UP_PACKED_TARBALL: join(directory, 'hurry-up.tgz') });
  for (const command of [
    'pnpm run check',
    `pnpm pack --config.ignore-scripts=true --out ${archive}`,
    'pnpm run test:ci',
    `pnpm run test:package --archive ${archive}`,
    'pnpm run test:inventory'
  ]) {
    await script(command, env);
  }
}

async function main([suite, ...args]) {
  const {
    values: { concurrency, shard, tap }
  } = parseArgs({
    args,
    options: { concurrency: { type: 'string' }, shard: { type: 'string' }, tap: { type: 'string' } }
  });
  if (suite === 'verify' && args.length) throw new Error('verify takes no options');
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'hurry-up-suite-'));
  try {
    process.env.HURRY_UP_CONFIG_HOME = privateDirectory(join(directory, 'config'));
    if (suite === 'verify') return await verify(directory);
    const selected = selectFiles(suite, shard);
    if (!selected.length) throw new Error(`Empty suite: ${suite}`);
    const flags = ['--test'];
    const selectedConcurrency = concurrency === undefined ? defaultConcurrency() : concurrency;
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
    await run(process.execPath, [...flags, ...selected], { env: stripT3Markers({ ...process.env }) });
  } finally {
    rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    if (!error.status) console.error(error.message);
    process.exitCode = error.status || 1;
  }
}
