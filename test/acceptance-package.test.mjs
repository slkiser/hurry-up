import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import { fileURLToPath } from 'node:url';
import { discoverSuites, getProductShards, selectFiles, verify } from './run-suite.mjs';
import { checkInventory } from './acceptance/inventory.mjs';
import fs from 'node:fs';
import os from 'node:os';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const read = name => readFileSync(path.join(root, name), 'utf8');
const pkg = JSON.parse(read('package.json'));

test('ACC-package: public 0.x package never installs into agent profiles by lifecycle script', () => {
  assert.equal(pkg.private, undefined);
  assert.deepEqual(pkg.publishConfig, { access: 'public' });
  assert.match(pkg.version, /^0\./);
  assert.equal(pkg.packageManager, 'pnpm@11.29.1');
  for (const script of ['preinstall', 'install', 'postinstall', 'prepare', 'prepublishOnly', 'publish', 'postpublish'])
    assert.equal(Object.hasOwn(pkg.scripts, script), false, script);
  assert.equal(pkg.scripts['hooks:install'], 'vp config --no-agent --hooks-dir .github/hooks');
  assert.deepEqual(pkg.bin, { 'hurry-up': 'bin/hurry-up.mjs' });
  for (const dir of ['bin', 'src', 'installer', 'integrations', 'skills', 'bench']) assert.ok(pkg.files.includes(dir), dir);
  for (const dir of [
    'prompt-exports',
    'native-evidence',
    'raw-transcripts',
    '.env',
    'vite.config.mjs',
    'tsconfig.json',
    'pnpm-workspace.yaml',
    '.github'
  ])
    assert.equal(pkg.files.includes(dir), false, dir);
});
test('ACC-package: packaging and offline verification use only the current integration surfaces', () => {
  for (const path of [
    'package.json',
    'test/acceptance/clean-offline.mjs',
    'test/acceptance/fingerprint.mjs',
    'test/acceptance/inventory.mjs'
  ]) {
    assert.doesNotMatch(
      read(path),
      /\.(?:claude|codex)-plugin|\.agents\/plugins|integrations\/plugin\.mjs|hurry-up-auto|['"]hooks['"]|hooks\/(?:hooks\.json|codex\.json|countdown\.mjs)/,
      path
    );
  }
});
test('ACC-package: the public CLI wrapper pins the matching product and has no lifecycle scripts', () => {
  const wrapper = JSON.parse(read('packages/hurry-up/package.json'));
  assert.equal(wrapper.name, 'hurry-up');
  assert.equal(wrapper.version, pkg.version);
  assert.equal(wrapper.private, undefined);
  assert.deepEqual(wrapper.publishConfig, { access: 'public' });
  assert.deepEqual(wrapper.dependencies, { '@slkiser/hurry-up': pkg.version });
  assert.equal(wrapper.scripts, undefined);
  assert.deepEqual(wrapper.bin, pkg.bin);
  assert.deepEqual(wrapper.files, ['bin', 'README.md', 'LICENSE']);
  assert.deepEqual(wrapper.engines, pkg.engines);
  assert.equal(read('packages/hurry-up/LICENSE'), read('LICENSE'));
});
test('ACC-package: the unscoped executable forwards --help to the product CLI', () => {
  const help = dir => execFileSync(process.execPath, [path.join(root, dir, pkg.bin['hurry-up']), '--help'], { encoding: 'utf8' });
  const output = help('packages/hurry-up');
  assert.match(output, /Usage: hurry-up /);
  assert.equal(output, help('.'));
});
test('ACC-package: installer dependencies are required, exact and locked', () => {
  assert.equal(fs.existsSync(path.join(root, 'package-lock.json')), false, 'pnpm is the only lockfile');
  assert.equal(pkg.optionalDependencies, undefined);
  const pnpm = parse(read('pnpm-lock.yaml'));
  assert.deepEqual(Object.keys(pnpm.importers['.'].dependencies).sort(), Object.keys(pkg.dependencies).sort());
  for (const [name, version] of Object.entries(pkg.dependencies)) {
    assert.equal(pnpm.importers['.'].dependencies[name].specifier, version);
    assert.equal(pnpm.importers['.'].dependencies[name].version, version);
  }
  for (const name of ['@clack/prompts', 'jsonc-parser', 'yaml', 'smol-toml']) {
    const kind = name === 'yaml' ? 'devDependencies' : 'dependencies';
    const pinned = pkg[kind][name];
    assert.equal(pnpm.importers['.'][kind][name].specifier, pinned);
    assert.equal(pnpm.importers['.'][kind][name].version, pinned);
    assert.match(pinned, /^\d+\.\d+\.\d+$/);
    const dependency = pnpm.packages[`${name}@${pinned}`];
    assert.notEqual(dependency.optional, true);
    assert.match(dependency.resolution.integrity, /^sha512-/);
  }
});
test('ACC-package: Vite+ stays in contributor tooling with strict dependency policy and staged rollback defaults', async () => {
  const workspace = parse(read('pnpm-workspace.yaml'));
  assert.deepEqual(workspace.allowBuilds, { esbuild: true, 'msgpackr-extract': true, protobufjs: false });
  assert.equal(workspace.blockExoticSubdeps, true);
  assert.equal(workspace.minimumReleaseAge, 1440);
  assert.equal(workspace.minimumReleaseAgeStrict, true);
  assert.equal(workspace.minimumReleaseAgeIgnoreMissingTime, false);
  const vitePlus = JSON.parse(read('node_modules/vite-plus/package.json'));
  assert.equal(pkg.devDependencies['vite-plus'], '1.11.1');
  assert.equal(vitePlus.version, pkg.devDependencies['vite-plus']);
  assert.match(pkg.devDependencies.vite, /^npm:@voidzero-dev\/vite-plus-core@\d+\.\d+\.\d+$/);
  assert.equal(pkg.devDependencies.vite, vitePlus.dependencies.vite);
  assert.equal(workspace.overrides['vite@*'], pkg.devDependencies.vite);
  for (const [script, command] of Object.entries({
    check: 'vp check',
    format: 'vp fmt',
    lint: 'vp lint',
    verify: 'node test/run-suite.mjs verify',
    'verify:fast': 'pnpm run check && pnpm run test:pre-push && pnpm run test:inventory',
    test: 'node test/run-suite.mjs product',
    'test:product': 'node test/run-suite.mjs product',
    'test:ci': 'node test/run-suite.mjs product --concurrency=2 --tap=node_modules/.test-results.tap',
    'test:pre-push': 'node test/run-suite.mjs pre-push --concurrency=3',
    'test:windows-gate': 'node test/run-suite.mjs windows-gate --concurrency=2',
    'test:bench': 'node test/run-suite.mjs bench --concurrency=1',
    'test:all': 'node test/run-suite.mjs all --concurrency=1',
    'test:acceptance': 'node test/run-suite.mjs acceptance',
    'test:package': 'node bench/package.mjs',
    'test:inventory': 'node test/acceptance/inventory.mjs'
  }))
    assert.equal(pkg.scripts[script], command);
  assert.equal(read('.github/hooks/pre-commit').trim(), 'vp staged');
  assert.equal(read('.github/hooks/pre-push').trim(), 'pnpm verify:fast');
  const { default: config } = await import('../vite.config.mjs');
  assert.deepEqual(config.staged, { '*.{js,cjs,mjs,json,jsonc,css,toml,yaml,yml}': 'vp check --fix --no-error-on-unmatched-pattern' });
  assert.equal(config.test, undefined, 'node --test owns the tests');
});
test('ACC-package: strict JSDoc checks use Vite+ and development-only Node 22 types', async () => {
  const { default: config } = await import('../vite.config.mjs');
  assert.equal(config.lint.options.typeAware, true);
  assert.equal(config.lint.options.typeCheck, true);
  const { compilerOptions } = JSON.parse(read('tsconfig.json'));
  for (const key of ['strict', 'noEmit', 'allowJs']) assert.equal(compilerOptions[key], true, key);
  assert.equal(pkg.dependencies['@types/node'], undefined);
  const version = pkg.devDependencies['@types/node'];
  assert.match(version, /^22\.\d+\.\d+$/);
  const lock = parse(read('pnpm-lock.yaml')).importers['.'].devDependencies;
  assert.deepEqual(lock['@types/node'], { specifier: version, version });
});
test('ACC-inventory: unavailable native CLIs remain nine visible pending rows without skipping shared checks', () => {
  // No CLI on PATH and an empty folder of pinned copies (the bench never takes a CLI from PATH).
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'hurryup-no-clis-'));
  let result;
  try {
    result = checkInventory({ env: { PATH: '', HURRYUP_BENCH_CLI_DIR: empty } });
  } finally {
    fs.rmSync(empty, { recursive: true, force: true });
  }
  assert.equal(result.inventoryCommandExit, 2);
  assert.equal(result.rows.length, 9);
  assert.ok(result.inventory.every(r => r.status === 'missing-executable'));
  assert.equal(result.nativeVerified, false);
});

test('ACC-package: full verification checks, packs once, and reuses the same archive through inventory', async () => {
  const dir = path.join(os.tmpdir(), 'package with spaces ü');
  const archive = process.platform === 'win32' ? '"%HURRY_UP_PACKED_TARBALL%"' : '"$HURRY_UP_PACKED_TARBALL"';
  const commands = [];
  await verify(dir, (command, env) => {
    assert.equal(env.HURRY_UP_PACKED_TARBALL, path.join(dir, 'hurry-up.tgz'));
    commands.push(command);
  });
  assert.deepEqual(commands, [
    'pnpm run check',
    `pnpm pack --config.ignore-scripts=true --out ${archive}`,
    'pnpm run test:ci',
    `pnpm run test:package --archive ${archive}`,
    'pnpm run test:inventory'
  ]);
});

const workflow = parse(read('.github/workflows/test.yml'));
const jobs = workflow.jobs;

test('ACC-CI: read-only jobs run offline with pinned tools and frozen installs', () => {
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  assert.equal(workflow.defaults.run.shell, 'bash');
  assert.equal(workflow.env.HURRYUP_NATIVE_CONSENT, '');
  assert.deepEqual(Object.keys(jobs).sort(), ['bench', 'unix', 'windows-fast', 'windows-full']);
  for (const job of Object.values(jobs)) {
    const actions = job.steps.filter(step => step.uses);
    for (const step of actions) assert.match(step.uses, /@[a-f0-9]{40}$/);
    const [checkout, node, provision] = actions;
    assert.match(checkout.uses, /^actions\/checkout@/);
    assert.equal(checkout.with['persist-credentials'], false);
    assert.equal(node.uses, 'actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce');
    assert.equal(node.with['package-manager-cache'], false);
    assert.equal(provision.uses, 'voidzero-dev/setup-vp@18364cd6654b7cbd8e66ce9e864c858e19681f28');
    assert.equal(provision.with['node-manager'], false);
    assert.equal(provision.with.cache, true);
    assert.deepEqual(parse(provision.with['run-install']).args, ['--frozen-lockfile', '--ignore-scripts']);
    assert.ok(job.steps.indexOf(provision) < job.steps.findIndex(step => step.run?.startsWith('pnpm run ')), 'installed before checks');
    for (const context of [job, ...job.steps]) {
      assert.equal(context.env?.HURRYUP_NATIVE_CONSENT, undefined);
      assert.equal(context['continue-on-error'], undefined);
      if (context.run) {
        assert.doesNotMatch(
          context.run,
          /\bnpm\s+(?:ci|install|test|run|publish)\b|--allow-provider-traffic|\bbench\s+--\s+run\b|completion:/
        );
        assert.doesNotMatch(context.run, /test:all|bench\/native|pnpm (?:run )?bench\b/);
      }
    }
    for (const artifact of actions.slice(3)) {
      assert.equal(artifact.uses, 'actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9');
      assert.equal(artifact.with.archive ?? true, true);
      assert.equal(artifact.if, 'always()');
      assert.equal(artifact.with['retention-days'], 7);
    }
  }
});

test('ACC-CI: only ordinary pull requests take the fast Windows path, main and releases keep every run', () => {
  assert.deepEqual(workflow.on.push, { branches: ['main'], tags: ['v*'] });
  assert.deepEqual(workflow.on.pull_request.types, ['opened', 'synchronize', 'reopened', 'labeled', 'unlabeled']);
  assert.deepEqual(workflow.on.schedule, [{ cron: '0 6 * * *' }]);
  const input = workflow.on.workflow_dispatch.inputs.full_matrix;
  assert.equal(input.type, 'boolean');
  assert.equal(input.default, true);
  const cancel = "github.event_name == 'pull_request' || (github.ref_type == 'branch' && github.ref != 'refs/heads/main')";
  assert.equal(workflow.concurrency['cancel-in-progress'], '${{ ' + cancel + ' }}');
  assert.ok(workflow.concurrency.group.includes(`(${cancel}) && 'latest' || github.run_id`));
  assert.equal(jobs.unix.if, undefined);
  const labeled = "contains(github.event.pull_request.labels.*.name, 'full-windows')";
  assert.equal(jobs['windows-fast'].if, `github.event_name == 'pull_request' && !${labeled}`);
  assert.equal(
    jobs['windows-full'].if,
    "github.event_name == 'push' || github.event_name == 'schedule' || " +
      "(github.event_name == 'workflow_dispatch' && inputs.full_matrix) || " +
      `(github.event_name == 'pull_request' && ${labeled})`
  );
  assert.equal(jobs['windows-full']['timeout-minutes'], 45);
  assert.equal(jobs['windows-full'].env.SHARD, '${{ matrix.shard }}');
});

test('ACC-CI: all three operating systems run shared checks without file-existence skips or inference', () => {
  const tap = '--tap=test-results/${{ matrix.os }}-${{ matrix.node }}.tap';
  const archive = { HURRY_UP_PACKED_TARBALL: '${{ runner.temp }}/hurry-up.tgz' };
  const pack = 'pnpm pack --config.ignore-scripts=true --out "$HURRY_UP_PACKED_TARBALL"';
  for (const [name, command] of Object.entries({
    unix: 'pnpm run test:ci ' + tap,
    'windows-fast': 'pnpm run test:windows-gate ' + tap,
    'windows-full':
      'node test/run-suite.mjs product --shard ${{ matrix.shard }}/3 --concurrency=2 --tap=test-results/windows-${{ matrix.node }}-shard-${{ matrix.shard }}.tap'
  })) {
    const job = jobs[name],
      full = name === 'windows-full';
    assert.equal(job['runs-on'], '${{ matrix.os }}');
    assert.equal(job.strategy['fail-fast'], false);
    assert.deepEqual(job.strategy.matrix, {
      os: name === 'unix' ? ['ubuntu-latest', 'macos-latest'] : ['windows-latest'],
      node: ['22', '24', '26'],
      ...(full ? { shard: [1, 2, 3] } : {})
    });
    assert.equal(job.steps[1].with['node-version'], '${{ matrix.node }}');
    assert.deepEqual(
      job.steps.filter(step => step.run).map(step => step.run),
      [
        'pnpm run check',
        full ? pack + '\necho "HURRY_UP_PACKED_TARBALL=$HURRY_UP_PACKED_TARBALL" >> "$GITHUB_ENV"\n' : pack,
        command,
        'pnpm run test:package --archive "$HURRY_UP_PACKED_TARBALL"',
        'pnpm run test:inventory'
      ]
    );
    for (const step of job.steps.slice(0, 4)) assert.equal(step.if, undefined, name);
    assert.equal(job.steps[4].if, full ? 'matrix.shard == 1' : undefined);
    assert.equal(job.steps[5].if, undefined, name);
    for (const step of job.steps.slice(6, 8)) assert.equal(step.if, full ? 'matrix.shard == 1' : undefined);
    assert.deepEqual(job.steps[4].env, archive);
    assert.deepEqual(job.steps[5].env, full ? undefined : archive);
    assert.deepEqual(job.steps[6].env, archive);
    assert.equal(job.steps.find(step => step.name === 'Retain dependency-resolution evidence').with.path, 'pnpm-lock.yaml');
    const results = job.steps.find(step => step.name === 'Retain test results');
    assert.equal(results.with.path, 'test-results/*.tap');
    for (const step of job.steps.slice(8)) {
      assert.ok(step.with.name.endsWith("${{ github.job }}-${{ matrix.os }}-${{ matrix.node }}-${{ env.SHARD || 'all' }}"));
    }
    assert.ok(!job.steps.some(step => /test:bench/.test(step.run)));
  }
});

test('ACC-CI: the offline bench checks relevant PR paths on Linux and runs macOS sandbox tests on every other trigger', () => {
  const job = jobs.bench;
  assert.equal(job.if, undefined);
  assert.equal(job['runs-on'], "${{ github.event_name == 'pull_request' && 'ubuntu-latest' || 'macos-latest' }}");
  const [checkout, node, changes, install, bench, upload] = job.steps;
  assert.equal(checkout.with['fetch-depth'], 0);
  assert.equal(node.with['node-version'], '24');
  assert.equal(changes.if, "github.event_name == 'pull_request'");
  assert.deepEqual(changes.env, { BASE: '${{ github.event.pull_request.base.sha }}', HEAD: '${{ github.event.pull_request.head.sha }}' });
  assert.ok(changes.run.includes("'diff', '--quiet', '--no-renames', BASE + '...' + HEAD"));
  for (const name of [
    'bench/',
    'test/bench*',
    'test/acceptance*',
    'test/fixtures/',
    'test/product-contracts.test.mjs',
    'test/run-suite.mjs',
    'bin/',
    'packages/',
    'src/',
    'installer/',
    'integrations/',
    'package.json',
    'pnpm-lock.yaml',
    '.github/workflows/test.yml'
  ]) {
    assert.ok(changes.run.includes(`'${name}'`), name);
  }
  assert.match(changes.run, /diff.status === 0/);
  assert.match(changes.run, /Skipping offline bench/);
  assert.equal(install.if, "steps.changes.outputs.skip != 'true'");
  assert.equal(bench.if, install.if);
  assert.equal(bench.run, 'pnpm run test:bench --tap=test-results/bench-24.tap');
  assert.equal(upload.with.path, 'test-results/bench-24.tap');
  assert.equal(upload.with.name, 'test-results-bench-${{ runner.os }}-24');
});

test('ACC-CI: every test file is deliberately in the product set or the bench set, never both or neither', () => {
  const files = fs
    .readdirSync(new URL('.', import.meta.url))
    .filter(name => name.endsWith('.test.mjs'))
    .sort()
    .map(name => `test/${name}`);
  const { product, bench, all, acceptance } = discoverSuites();
  assert.deepEqual(all, files);
  assert.deepEqual([...product, ...bench].sort(), files);
  assert.deepEqual(
    acceptance,
    files.filter(file => file.startsWith('test/acceptance-'))
  );
  const required = /^(?:product-.*|core|store|readings|acceptance-(?:core|observations|transcript|package))\.test\.mjs$/;
  assert.deepEqual(
    product,
    files.filter(file => required.test(path.basename(file)))
  );
  for (const file of product) assert.ok(!file.startsWith('test/bench'), file);
  assert.deepEqual(selectFiles('product'), product);
  assert.deepEqual(selectFiles('bench'), bench);
});

test('ACC-CI: suite discovery rejects unclassified test files, including new acceptance tests', () => {
  for (const name of ['unclassified.test.mjs', 'acceptance-new.test.mjs']) {
    assert.throws(() => discoverSuites([name]), { message: `Unclassified test file: test/${name}` });
  }
});

test('ACC-CI: the three deterministic Windows shards cover the product exactly once', () => {
  const { product } = discoverSuites();
  const shards = [1, 2, 3].map(index => selectFiles('product', `${index}/3`));
  assert.deepEqual(shards, getProductShards(3, [...product].reverse()));
  assert.deepEqual(shards.flat().sort(), product);
  const steps = jobs['windows-full'].steps;
  for (const prefix of ['pnpm pack ', 'pnpm run test:package ']) {
    assert.equal(steps.find(step => step.run?.startsWith(prefix)).if, 'matrix.shard == 1');
  }
  for (const name of ['product-contracts', 'product-evidence']) assert.ok(shards[0].includes(`test/${name}.test.mjs`), name);
  const heavy =
    /product-(?:codex-(?:accounting|commands|helpers|lifecycle)|t3code-(?:requests|tools|delegation)|claude-lifecycle|installer)\.test\.mjs$/;
  for (const shard of shards) assert.equal(shard.filter(file => heavy.test(file)).length, 3);
  for (const invalid of ['0/3', '1/0', '4/3', '1.5/3', '1/3x']) assert.throws(() => selectFiles('product', invalid));
  assert.throws(() => selectFiles('bench', '1/3'));
});

test('ACC-CI: both fast gates include core, contract, activation, skill and package checks, with real OS and T3 coverage on Windows', () => {
  const { product } = discoverSuites();
  for (const suite of ['pre-push', 'windows-gate']) {
    const selected = selectFiles(suite);
    assert.equal(new Set(selected).size, selected.length);
    assert.ok(selected.length > 0 && selected.length < product.length);
    for (const file of selected) assert.ok(product.includes(file), file);
    const required = [
      'core',
      'store',
      'readings',
      'acceptance-core',
      'acceptance-package',
      'product-activation',
      'product-contracts',
      'product-skills-cli'
    ];
    if (suite === 'windows-gate') required.push('product-installer', 'product-evidence', 'product-t3code-requests');
    else required.push('product-explicit', 'product-limits', 'product-runtime', 'product-shared-skill', 'product-toml');
    for (const name of required) assert.ok(selected.includes(`test/${name}.test.mjs`), name);
  }
});
