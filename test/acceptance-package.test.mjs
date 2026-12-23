import { classifyDocsOnly, diffRange, docsOnly, isDocsOnlyPath, parseNameStatusZ } from '../.github/scripts/ci-paths.mjs';
import { validateRelease, releaseNotes, registryStatus, waitForRegistry } from '../.github/scripts/release.mjs';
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
    'test:concurrency': 'node test/run-suite.mjs concurrency --concurrency=1',
    'bench:concurrency': 'node bench/concurrency.mjs',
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
  assert.equal(result.availability, 'unavailable');
  assert.deepEqual(result.checks, { inventory: 'passed', nativeVerification: 'skipped' });
  assert.ok(!result.scenarios.includes('late-settlement'));
  for (const [name, count] of Object.entries(result.fileCounts)) assert.equal(count, selectFiles(name).length);
  assert.deepEqual(
    result.hostOutcomes,
    Object.fromEntries(['codex', 'claude', 'opencode', 'pi', 'grok'].map(host => [host, 'unavailable']))
  );
  assert.equal(result.concurrency.capacityCells, 16);
  assert.equal(result.concurrency.files.length, 4);
  assert.deepEqual(result.lateSettlement, { status: 'unsupported', hosts: [] });
  assert.deepEqual(result.concurrency.files, selectFiles('concurrency'));
  for (const [name, files] of Object.entries(result.tests)) assert.deepEqual(files, selectFiles(name));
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
  assert.deepEqual(Object.keys(jobs).sort(), ['bench', 'check', 'unix', 'windows-fast', 'windows-full']);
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

test('ACC-CI: Check runs once before classifying changes with full history', () => {
  const job = jobs.check;
  assert.equal(job.name, 'Check');
  assert.equal(job['runs-on'], 'ubuntu-latest');
  assert.equal(job['timeout-minutes'], 10);
  assert.equal(job.if, undefined);
  assert.deepEqual(job.outputs, { docs_only: '${{ steps.changes.outputs.docs_only }}' });
  const [checkout, node, , check, changes] = job.steps;
  assert.equal(checkout.with['fetch-depth'], 0);
  assert.equal(node.with['node-version'], '24');
  for (const step of job.steps) assert.equal(step.if, undefined);
  assert.equal(check.run, 'pnpm run check');
  assert.deepEqual(
    Object.values(jobs).flatMap(job => job.steps.filter(step => step.run === check.run)),
    [check]
  );
  assert.equal(changes.id, 'changes');
  assert.equal(changes.run, 'node .github/scripts/ci-paths.mjs');
  assert.deepEqual(changes.env, {
    EVENT_NAME: '${{ github.event_name }}',
    REF_TYPE: '${{ github.ref_type }}',
    BASE: '${{ github.event.pull_request.base.sha }}',
    HEAD: '${{ github.event.pull_request.head.sha }}',
    BEFORE: '${{ github.event.before }}',
    AFTER: '${{ github.event.after }}',
    FULL_WINDOWS: "${{ contains(github.event.pull_request.labels.*.name, 'full-windows') }}"
  });
});

test('ACC-CI: only allowlisted additions and modifications can skip the matrix', () => {
  const allowed = [
    'README.md',
    'packages/hurry-up/README.md',
    'CHANGELOG.md',
    'LICENSE',
    'packages/hurry-up/LICENSE',
    '.github/CONTRIBUTING.md',
    '.github/SECURITY.md',
    'docs/guide/intro.md',
    'docs/a b.png'
  ];
  const paths = parseNameStatusZ(allowed.map((path, i) => `${i ? 'A' : 'M'}\0${path}\0`).join(''));
  assert.deepEqual(paths, allowed);
  assert.equal(classifyDocsOnly(paths, Buffer.from('same'), Buffer.from('same')), true);
  for (const path of ['LICENSE', 'packages/hurry-up/LICENSE']) {
    assert.equal(classifyDocsOnly([path], Buffer.from('root'), Buffer.from('wrapper')), false);
    assert.equal(classifyDocsOnly([path], Buffer.from('root')), false);
    assert.equal(classifyDocsOnly([path], Buffer.alloc(0), Buffer.alloc(0)), false);
  }
  assert.equal(classifyDocsOnly(['README.md']), true);
  for (const path of [
    'skills/hurry-up/SKILL.md',
    'src/index.mjs',
    'package.json',
    '.github/workflows/test.yml',
    '.github/scripts/ci-paths.mjs',
    'docs/../src/index.mjs',
    'docs/',
    'docs//x',
    'docs/a\nb.png',
    'docs/faq?.md',
    'docs/notes:v2.md',
    'docs/trailing.',
    'docs/trailing /guide.md',
    './README.md',
    'other.md'
  ]) {
    assert.equal(isDocsOnlyPath(path), false, path);
    assert.equal(classifyDocsOnly(['README.md', path]), false, path);
  }
  for (const record of ['', 'M\0README.md', 'D\0LICENSE\0', 'T\0README.md\0', 'R100\0docs/a\0docs/b\0', 'C100\0docs/a\0docs/b\0']) {
    assert.equal(classifyDocsOnly(parseNameStatusZ(record)), false, record);
  }
  assert.equal(classifyDocsOnly(parseNameStatusZ('M\0README.md\0D\0docs/CHANGELOG.md\0')), false);
});

test('ACC-CI: protected events and inconclusive Git comparisons run the matrix', () => {
  const from = 'a'.repeat(40),
    to = 'b'.repeat(40);
  const push = { EVENT_NAME: 'push', REF_TYPE: 'branch', BEFORE: from, AFTER: to };
  const pr = { EVENT_NAME: 'pull_request', FULL_WINDOWS: 'false', BASE: from, HEAD: to };
  assert.equal(diffRange(push), `${from}..${to}`);
  assert.equal(diffRange(pr), `${from}...${to}`);
  for (const env of [
    { ...push, REF_TYPE: 'tag' },
    { ...push, EVENT_NAME: 'schedule' },
    { ...push, EVENT_NAME: 'workflow_dispatch' },
    { ...pr, FULL_WINDOWS: 'true' },
    { ...pr, HEAD: '' },
    { ...pr, BASE: '' },
    { ...push, AFTER: '' },
    { ...push, BEFORE: '' },
    { ...push, BEFORE: '0'.repeat(40) },
    { ...push, BEFORE: 'invalid' }
  ])
    assert.equal(diffRange(env), null);
  assert.equal(docsOnly(push), false);
  assert.equal(docsOnly(pr), false);
});

test('ACC-CI: Git diffs drive the classifier and GitHub output', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hurry-up-ci-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // A pre-push hook can export Git variables pointing at the invoking repository.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  const git = (...args) => execFileSync('git', args, { cwd: dir, env, encoding: 'utf8' }).trim();
  git('init', '--quiet', '--object-format=sha1');
  git('config', 'user.name', 'CI test');
  git('config', 'user.email', 'ci@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.hooksPath', '.git/no-hooks');
  const script = '.github/scripts/ci-paths.mjs';
  const output = path.join(dir, '.git', 'output');
  const commit = changes => {
    for (const [name, content] of Object.entries(changes)) {
      const file = path.join(dir, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      if (content === null) fs.unlinkSync(file);
      else fs.writeFileSync(file, content);
    }
    git('add', '-A');
    git('commit', '-qm', 'fixture');
    return git('rev-parse', 'HEAD');
  };
  let before = commit({ [script]: read(script) });
  const check = (changes, expected, pr = false) => {
    const after = commit(changes);
    const event = pr
      ? { EVENT_NAME: 'pull_request', FULL_WINDOWS: 'false', BASE: before, HEAD: after }
      : { EVENT_NAME: 'push', REF_TYPE: 'branch', BEFORE: before, AFTER: after };
    assert.equal(docsOnly(event, dir, env), expected);
    fs.writeFileSync(output, '');
    execFileSync(process.execPath, [script], { cwd: dir, env: { ...env, ...event, GITHUB_OUTPUT: output } });
    assert.equal(readFileSync(output, 'utf8'), `docs_only=${expected}\n`);
    before = after;
  };
  check({ 'README.md': 'readme' }, true);
  check({ 'docs/guide.md': 'guide' }, true, true);
  check({ 'src/app.mjs': 'export {}' }, false);
  check({ 'README.md': null }, false);
  check({ LICENSE: 'same', 'packages/hurry-up/LICENSE': 'same' }, true);
  check({ LICENSE: 'different' }, false);
});

test('ACC-CI: PRs cancel whole runs and branch pushes cancel only eligible jobs', () => {
  assert.deepEqual(workflow.on.push, { branches: ['main'], tags: ['v*'] });
  assert.deepEqual(workflow.on.pull_request.types, ['opened', 'synchronize', 'reopened', 'labeled', 'unlabeled']);
  assert.deepEqual(workflow.on.schedule, [{ cron: '0 6 * * *' }]);
  const input = workflow.on.workflow_dispatch.inputs.full_matrix;
  assert.equal(input.type, 'boolean');
  assert.equal(input.default, true);
  assert.deepEqual(workflow.concurrency, {
    group: "hurry-up-tests-${{ github.ref }}-${{ github.event_name == 'pull_request' && 'latest' || github.run_id }}",
    'cancel-in-progress': "${{ github.event_name == 'pull_request' }}"
  });
  assert.equal(jobs.check.concurrency, undefined);
  assert.equal(jobs['windows-fast'].concurrency, undefined);
  const branch = "github.event_name == 'push' && github.ref_type == 'branch'";
  for (const [name, axes] of Object.entries({
    unix: '${{ matrix.os }}-${{ matrix.node }}-',
    'windows-full': '${{ matrix.node }}-${{ matrix.shard }}-',
    bench: ''
  })) {
    assert.deepEqual(jobs[name].concurrency, {
      group: 'hurry-up-tests-' + name + '-${{ github.ref }}-' + axes + '${{ (' + branch + ") && 'latest' || github.run_id }}",
      'cancel-in-progress': '${{ ' + branch + ' }}'
    });
  }
  const guard = "needs.check.outputs.docs_only != 'true'";
  for (const name of ['unix', 'bench', 'windows-fast', 'windows-full']) assert.equal(jobs[name].needs, 'check');
  assert.equal(jobs.unix.if, guard);
  assert.equal(jobs.bench.if, guard);
  const labeled = "contains(github.event.pull_request.labels.*.name, 'full-windows')";
  assert.equal(jobs['windows-fast'].if, `${guard} && github.event_name == 'pull_request' && !${labeled}`);
  assert.equal(
    jobs['windows-full'].if,
    `${guard} && (github.event_name == 'push' || github.event_name == 'schedule' || ` +
      "(github.event_name == 'workflow_dispatch' && inputs.full_matrix) || " +
      `(github.event_name == 'pull_request' && ${labeled}))`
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
        full ? pack + '\necho "HURRY_UP_PACKED_TARBALL=$HURRY_UP_PACKED_TARBALL" >> "$GITHUB_ENV"\n' : pack,
        command,
        'pnpm run test:package --archive "$HURRY_UP_PACKED_TARBALL"',
        'pnpm run test:inventory'
      ]
    );
    assert.equal(job.steps[0].with['fetch-depth'], undefined);
    for (const step of job.steps.slice(0, 3)) assert.equal(step.if, undefined, name);
    const [archiveStep, product, packageStep, inventory] = job.steps.slice(3);
    for (const step of [archiveStep, packageStep, inventory]) assert.equal(step.if, full ? 'matrix.shard == 1' : undefined);
    assert.equal(product.if, undefined, name);
    assert.deepEqual(archiveStep.env, archive);
    assert.deepEqual(product.env, full ? undefined : archive);
    assert.deepEqual(packageStep.env, archive);
    assert.equal(job.steps.find(step => step.name === 'Retain dependency-resolution evidence').with.path, 'pnpm-lock.yaml');
    const results = job.steps.find(step => step.name === 'Retain test results');
    assert.equal(results.with.path, 'test-results/*.tap');
    for (const step of job.steps.slice(7)) {
      assert.ok(step.with.name.endsWith("${{ github.job }}-${{ matrix.os }}-${{ matrix.node }}-${{ env.SHARD || 'all' }}"));
    }
    assert.ok(!job.steps.some(step => /test:bench/.test(step.run)));
  }
});

test('ACC-CI: the offline bench checks relevant PR paths on Linux and runs macOS sandbox tests on every other trigger', () => {
  const job = jobs.bench;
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
  const tiers = ['-adapters', '-matrix', '-simulator', ''].map(suffix => 'test/bench-concurrency' + suffix + '.test.mjs');
  assert.deepEqual(selectFiles('concurrency'), tiers);
  for (const file of tiers) assert.ok(bench.includes(file));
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
      'product-skills'
    ];
    if (suite === 'windows-gate') required.push('product-installer', 'product-evidence', 'product-t3code-requests');
    else required.push('product-explicit', 'product-limits', 'product-runtime', 'product-shared-skill', 'product-toml');
    for (const name of required) assert.ok(selected.includes(`test/${name}.test.mjs`), name);
  }
});

const releaseSource = read('.github/workflows/release.yml');
const release = parse(releaseSource);
const { verify: verifyJob, publish: publishJob } = release.jobs;

test('ACC-release: version tags and manual dispatches share one group without cancelling an active release', () => {
  assert.deepEqual(Object.keys(release.on).sort(), ['push', 'workflow_dispatch']);
  assert.deepEqual(release.on.push, { tags: ['v*'] });
  const { tag, dry_run } = release.on.workflow_dispatch.inputs;
  assert.equal(tag.type, 'string');
  assert.equal(tag.required, false);
  assert.equal(dry_run.type, 'boolean');
  assert.equal(dry_run.default, true);
  assert.deepEqual(release.concurrency, { group: 'hurry-up-release', 'cancel-in-progress': false });
  assert.equal(verifyJob.if, 'github.event.deleted != true');
  assert.equal(publishJob.env.DRY_RUN, "${{ github.event_name == 'workflow_dispatch' && github.event.inputs.dry_run != 'false' }}");
});

test('ACC-release: pinned, credential-free setup precedes release validation in both jobs', () => {
  assert.deepEqual(release.defaults, workflow.defaults);
  assert.deepEqual(release.env, workflow.env);
  assert.deepEqual(Object.keys(release.jobs), ['verify', 'publish']);
  assert.deepEqual(release.permissions, { contents: 'read' });
  assert.deepEqual(verifyJob.permissions, { contents: 'read' });
  assert.deepEqual(publishJob.permissions, { contents: 'write', 'id-token': 'write' });
  assert.equal(publishJob.needs, 'verify');
  assert.doesNotMatch(
    releaseSource,
    /registry-url|NPM_TOKEN|NODE_AUTH_TOKEN|NPM_CONFIG_PROVENANCE|\bnpm\s+publish\b|--publish-wait-timeout|continue-on-error/i
  );
  for (const job of [verifyJob, publishJob]) {
    assert.equal(job['runs-on'], 'ubuntu-latest');
    assert.equal(job['timeout-minutes'], 20);
    const [checkout, node, install, validate] = job.steps;
    assert.deepEqual(
      job.steps.filter(step => step.uses),
      [checkout, node, install]
    );
    assert.equal(checkout.uses, 'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1');
    assert.equal(checkout.with['persist-credentials'], false);
    assert.equal(node.uses, 'actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce');
    assert.deepEqual(node.with, { 'node-version': '24', 'package-manager-cache': false });
    assert.equal(install.uses, 'voidzero-dev/setup-vp@18364cd6654b7cbd8e66ce9e864c858e19681f28');
    assert.deepEqual(install.with, jobs.unix.steps[2].with);
    assert.equal(validate.env.REQUESTED_TAG, "${{ github.event_name == 'push' && github.ref_name || inputs.tag }}");
    assert.equal(validate.run, 'node .github/scripts/release.mjs validate "$REQUESTED_TAG" "$(pnpm --version)" >> "$GITHUB_ENV"');
  }
});

test('ACC-release: verify packs both packages and reuses the tested product archive', () => {
  const [check, pack, ci, archive, inventory] = verifyJob.steps.slice(4);
  assert.equal(check.run, 'pnpm run check');
  assert.deepEqual(pack.run.trim().split('\n'), [
    'pnpm pack --config.ignore-scripts=true --out "$HURRY_UP_PACKED_TARBALL"',
    'pnpm --dir packages/hurry-up pack --config.ignore-scripts=true --out "$RUNNER_TEMP/wrapper.tgz"'
  ]);
  for (const step of [pack, ci, archive]) assert.deepEqual(step.env, { HURRY_UP_PACKED_TARBALL: '${{ runner.temp }}/hurry-up.tgz' });
  assert.equal(ci.run, 'pnpm run test:ci');
  assert.equal(archive.run, 'pnpm run test:package --archive "$HURRY_UP_PACKED_TARBALL"');
  assert.equal(inventory.run, 'pnpm run test:inventory');
  for (const step of verifyJob.steps) assert.equal(step.if, undefined);
});

test('ACC-release: dry runs extract notes and preview both packages without entering live steps', () => {
  const [notes, preview, ...live] = publishJob.steps.slice(4);
  assert.equal(notes.if, undefined);
  assert.equal(notes.run, 'node .github/scripts/release.mjs notes "$TAG" > "$RUNNER_TEMP/notes.md"');
  assert.equal(preview.if, "env.DRY_RUN == 'true'");
  assert.deepEqual(preview.run.trim().split('\n'), [
    'pnpm --dir . publish --dry-run --access public --no-git-checks --ignore-scripts',
    'pnpm --dir packages/hurry-up publish --dry-run --access public --no-git-checks --ignore-scripts'
  ]);
  for (const step of live) assert.equal(step.if, "env.DRY_RUN == 'false'");
});

test('ACC-release: verify remote tag, publish and wait in dependency order, then create the release once', () => {
  const [tag, publish, create] = publishJob.steps.slice(6);
  for (const step of [tag, create]) assert.deepEqual(step.env, { GH_TOKEN: '${{ github.token }}' });
  assert.match(tag.run, /commits\/refs\/tags\/\$TAG.*\nif .*git rev-parse HEAD/);
  assert.equal(publish.env, undefined);
  assert.match(publish.run, /PRERELEASE.*--tag next/);
  const commands = publish.run.split('\n').map(line => line.trim());
  const status = commands.indexOf('state=$(node .github/scripts/release.mjs status "$name" "$TAG")');
  assert.ok(status >= 0);
  assert.deepEqual(commands.slice(status + 1, status + 5), [
    'if [[ "$state" == missing ]]; then',
    'pnpm --dir "$dir" publish --access public --provenance --no-git-checks --ignore-scripts "${dist_tag[@]}"',
    'fi',
    'node .github/scripts/release.mjs wait "$name" "$TAG"'
  ]);
  assert.ok(publish.run.endsWith('publish @slkiser/hurry-up .\npublish hurry-up packages/hurry-up\n'));
  assert.match(create.run, /if gh release view "\$TAG".*exit 0/);
  assert.match(create.run, /--generate-notes[^]*-s "\$RUNNER_TEMP\/notes.md".*--notes-file/);
  assert.match(create.run, /PRERELEASE.*--prerelease/);
  assert.ok(create.run.includes('gh release create "$TAG" --verify-tag "${args[@]}"'));
});

const wrapper = JSON.parse(read('packages/hurry-up/package.json'));
const pnpmVersion = pkg.packageManager.split('@')[1];

test('ACC-release: manual defaults and version tags validate against the two real manifests', () => {
  for (const input of ['', 'v' + pkg.version]) {
    assert.deepEqual(validateRelease(pkg, wrapper, input, pnpmVersion), { tag: 'v' + pkg.version, prerelease: pkg.version.includes('-') });
  }
});

test('ACC-release: mismatched package names, pins, versions, tags or pnpm fail before publishing', () => {
  assert.throws(() => validateRelease(pkg, wrapper, '', '0.0.0'), /Expected pnpm/);
  assert.throws(() => validateRelease({ ...pkg, name: 'other' }, wrapper, '', pnpmVersion), /names/);
  assert.throws(() => validateRelease(pkg, { ...wrapper, name: 'other' }, '', pnpmVersion), /names/);
  assert.throws(() => validateRelease(pkg, { ...wrapper, version: '9.0.0' }, '', pnpmVersion), /Wrapper/);
  for (const pin of [undefined, '9.0.0', '^' + pkg.version]) {
    assert.throws(() => validateRelease(pkg, { ...wrapper, dependencies: { [pkg.name]: pin } }, '', pnpmVersion), /dependency/);
  }
  for (const input of [pkg.version, 'v9.0.0', 'v' + pkg.version + '\nKEY=value']) {
    assert.throws(() => validateRelease(pkg, wrapper, input, pnpmVersion), /tag/);
  }
});

test('ACC-release: canonical prereleases select next and malformed versions are rejected even if all pins match', () => {
  const validate = version =>
    validateRelease({ ...pkg, version }, { ...wrapper, version, dependencies: { [pkg.name]: version } }, '', pnpmVersion);
  assert.deepEqual(validate('1.2.3'), { tag: 'v1.2.3', prerelease: false });
  assert.deepEqual(validate('1.2.3-rc.1'), { tag: 'v1.2.3-rc.1', prerelease: true });
  for (const version of ['1.0', '01.2.3', '1.2.3-', '1.2.3-rc..1', '1.2.3-01', '1.2.3+build', '1.2.3\nTAG=x']) {
    assert.throws(() => validate(version), /tag/);
  }
});

test('ACC-release: notes preserve nested headings and stop at the next version, with empty or absent sections falling back', () => {
  const log = '# Changes\r\n## 1.2.30\r\nOther\r\n## 1.2.3\r\n\r\n### Fixes\r\n- One\r\n\r\n## 1.2.2\r\n\r\n## 1.2.1-rc.1\r\nLast';
  assert.equal(releaseNotes(log, '1.2.3'), '### Fixes\n- One');
  assert.equal(releaseNotes(log, '1.2.1-rc.1'), 'Last');
  assert.equal(releaseNotes(log, '1.2.2'), '');
  assert.equal(releaseNotes(log, '1.2.0'), '');
});

const tarball = 'https://registry.npmjs.org/@slkiser/hurry-up/-/hurry-up-0.1.0.tgz';
const metadata = () => Response.json({ name: pkg.name, version: pkg.version, dist: { tarball } });

test('ACC-release: readiness checks the exact scoped version and its tarball immediately', async () => {
  const calls = [];
  const request = async (url, options) => {
    calls.push([url, options.method ?? 'GET']);
    return url === tarball ? new Response() : metadata();
  };
  await waitForRegistry(pkg.name, pkg.version, { request });
  assert.deepEqual(calls, [
    [`https://registry.npmjs.org/@slkiser%2Fhurry-up/${pkg.version}`, 'GET'],
    [tarball, 'HEAD']
  ]);
});

test('ACC-release: only a missing version permits publication, pending archives and registry errors do not', async () => {
  const status = code => registryStatus(wrapper.name, wrapper.version, async () => new Response(null, { status: code }));
  assert.equal(await status(404), 'missing');
  await assert.rejects(status(503), /HTTP 503/);
  await assert.rejects(
    registryStatus(wrapper.name, wrapper.version, async () => metadata()),
    /metadata/
  );
  const pending = async url => (url === tarball ? new Response(null, { status: 404 }) : metadata());
  assert.equal(await registryStatus(pkg.name, pkg.version, pending), 'pending');
});

test('ACC-release: readiness retries missing metadata and non-200 tarballs until both are public', async () => {
  const replies = [new Response(null, { status: 404 }), metadata(), new Response(null, { status: 503 }), metadata(), new Response()];
  const request = async () => replies.shift();
  await waitForRegistry(pkg.name, pkg.version, { request, intervalMs: 1, timeoutMs: 1000 });
  assert.equal(replies.length, 0);
});

test('ACC-release: registry polling stops at its deadline and reports the unavailable version', async () => {
  const request = async () => new Response(null, { status: 404 });
  await assert.rejects(
    waitForRegistry(wrapper.name, wrapper.version, { request, timeoutMs: 20, intervalMs: 5 }),
    /Timed out waiting for hurry-up@.*missing/
  );
});
