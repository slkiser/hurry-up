import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { BenchError, check, directory, hash, fingerprint, readJSON, writeJSON, noLinks, token } from './util.mjs';
import { command, requireCommand, offlineCommand } from './process.mjs';
import { environment, packageManagerEnv } from './workspace.mjs';

export function unpackArchive(archive, destination) {
  const compressed = fs.readFileSync(archive);
  check(compressed.length <= 64 * 1024 * 1024, 'ARCHIVE_SIZE', 'Archive exceeds 64 MiB.');
  const tar = zlib.gunzipSync(compressed, { maxOutputLength: 128 * 1024 * 1024 });
  directory(destination);
  const files = [];
  const seen = new Set();
  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every(n => n === 0)) break;
    const str = (a, b) => header.subarray(a, b).toString('utf8').replace(/\0.*$/s, '');
    const name = (str(345, 500) ? str(345, 500) + '/' : '') + str(0, 100),
      type = str(156, 157),
      size = parseInt(str(124, 136).trim() || '0', 8);
    check(Number.isSafeInteger(size) && size >= 0 && offset + 512 + size <= tar.length, 'ARCHIVE_HEADER', 'Invalid tar entry.');
    // PAX metadata is skipped, not allowed to override paths. npm's portable paths fit tar headers.
    if (type === 'x' || type === 'g') {
      offset += 512 + Math.ceil(size / 512) * 512;
      continue;
    }
    check(
      (type === '' || type === '0' || type === '5') && name.startsWith('package/') && !name.includes('\\') && !name.includes('\0'),
      'ARCHIVE_ENTRY',
      'Archive links and special files are forbidden.'
    );
    const relative = name.slice(8);
    check(!path.isAbsolute(relative) && relative.split('/').every(p => p !== '.' && p !== '..'), 'ARCHIVE_PATH', 'Unsafe archive path.');
    const target = path.join(destination, relative);
    if (type === '5') directory(target);
    else {
      check(!seen.has(relative), 'ARCHIVE_DUPLICATE', 'Duplicate archive entry.');
      seen.add(relative);
      directory(path.dirname(target));
      fs.writeFileSync(target, tar.subarray(offset + 512, offset + 512 + size), { flag: 'wx', mode: 0o600 });
      files.push(relative);
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  for (const required of ['package.json', 'bin/hurry-up.mjs', 'installer/cli.mjs', 'bench/native.mjs'])
    check(files.includes(required), 'ARCHIVE_MISSING', 'Packed product is missing a required entry point.', 1);
  for (const file of files)
    check(
      !/^(?:vite\.config\.[^/]+|pnpm-workspace\.yaml|tsconfig\.json|\.github(?:\/|$))/.test(file),
      'ARCHIVE_TOOLING',
      'Contributor tooling must not ship in the package.',
      1
    );
  const metadata = JSON.parse(fs.readFileSync(path.join(destination, 'package.json'), 'utf8'));
  check(metadata.version.startsWith('0.'), 'RELEASE_VERSION', 'Bench expects an unreleased 0.x build.');
  return { files, sha256: hash(compressed), version: metadata.version };
}
export async function installDependencies(packageRoot, env, { allowDownloads = false, store } = {}) {
  const pkg = readJSON(path.join(packageRoot, 'package.json'));
  if (!Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies }).length) return;
  const manager = process.env.npm_config_user_agent?.startsWith('npm/') ? 'npm' : 'pnpm';
  const args =
    manager === 'pnpm'
      ? [
          'install',
          '--prod',
          '--ignore-scripts',
          '--no-frozen-lockfile',
          ...(allowDownloads ? [] : ['--offline']),
          ...(store ? ['--store-dir', store] : [])
        ]
      : ['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', ...(allowDownloads ? [] : ['--offline'])];
  await requireCommand(manager, args, { cwd: packageRoot, env: packageManagerEnv(env), wallMs: 120000, maxBytes: 2 * 1024 * 1024 });
}
export async function installArchive(archive, prefix, env, { allowDownloads = false, store } = {}) {
  directory(prefix);
  const inspected = path.join(prefix, 'archive-check');
  unpackArchive(archive, inspected);
  const metadata = readJSON(path.join(inspected, 'package.json'));
  check(/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/.test(metadata.name), 'PACKAGE_NAME', 'Invalid package name.');
  writeJSON(path.join(prefix, 'package.json'), { name: 'hurry-up-disposable-install', version: '0.0.0', private: true }, true);
  const manager = process.env.npm_config_user_agent?.startsWith('npm/') ? 'npm' : 'pnpm';
  if (manager === 'pnpm') {
    // pnpm 11 reads workspace settings here rather than relying on .npmrc.
    fs.writeFileSync(path.join(prefix, 'pnpm-workspace.yaml'), 'nodeLinker: hoisted\n', { flag: 'wx', mode: 0o600 });
    fs.writeFileSync(path.join(prefix, '.npmrc'), 'node-linker=hoisted\n', { flag: 'wx', mode: 0o600 });
  }
  const args =
    manager === 'pnpm'
      ? ['add', '--prod', '--ignore-scripts', ...(allowDownloads ? [] : ['--offline']), ...(store ? ['--store-dir', store] : []), archive]
      : ['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', ...(allowDownloads ? [] : ['--offline']), archive];
  await requireCommand(manager, args, { cwd: prefix, env: packageManagerEnv(env), wallMs: 120000, maxBytes: 2 * 1024 * 1024 });
  const packageRoot = path.join(prefix, 'node_modules', metadata.name);
  noLinks(packageRoot);
  return { packageRoot, metadata };
}
const sameIdentity = (a, b) => a.dev === b.dev && a.ino === b.ino && a.birthtimeMs === b.birthtimeMs && a.mode === b.mode;
// Prepared dependencies never contain links. Do not ask a recursive copier to
// follow package-manager links or overwrite a previous incomplete tree.
export function copyDependencyTree(source, destination) {
  noLinks(source);
  const before = fs.lstatSync(source);
  check(
    !before.isSymbolicLink() && (before.isDirectory() || before.isFile()),
    'BUILD_LINK',
    'Dependencies must be regular files and directories.'
  );
  if (before.isDirectory()) {
    fs.mkdirSync(destination, { mode: 0o700 });
    for (const name of fs.readdirSync(source).sort()) copyDependencyTree(path.join(source, name), path.join(destination, name));
  } else {
    const fd = fs.openSync(source, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      check(sameIdentity(before, fs.fstatSync(fd)), 'DEPENDENCY_DRIFT', 'Dependency identity changed while copying.');
      fs.writeFileSync(destination, fs.readFileSync(fd), { flag: 'wx', mode: before.mode & 0o777 });
    } finally {
      fs.closeSync(fd);
    }
  }
  noLinks(source);
  const after = fs.lstatSync(source);
  check(
    sameIdentity(before, after) && before.size === after.size && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs,
    'DEPENDENCY_DRIFT',
    'Dependency changed while copying.'
  );
}
export async function preparePackage(profile, env, { allowDownloads = false } = {}) {
  const archiveHash = hash(fs.readFileSync(profile.archive));
  const root = directory(path.join(profile.taskStore, 'packages', archiveHash));
  const receipt = path.join(root, 'prepared.json');
  if (fs.existsSync(receipt)) {
    const r = readJSON(receipt);
    check(r.dependencyHash === fingerprint(root, ['dependencies']), 'DEPENDENCY_DRIFT', 'Prepared package dependencies changed.');
    return r;
  }
  const temp = fs.mkdtempSync(path.join(root, 'setup-')),
    tempIdentity = fs.lstatSync(temp);
  const pkg = path.join(temp, 'package');
  try {
    // Install the archive itself through the normal PATH package manager. The
    // hoisted dependency tree is then copied without links into each owned cell.
    const { metadata } = await installArchive(profile.archive, pkg, env, {
      allowDownloads,
      store: path.join(profile.taskStore, 'package-store')
    });
    const staged = directory(path.join(temp, 'dependencies')),
      deps = path.join(root, 'dependencies'),
      modules = path.join(pkg, 'node_modules');
    for (const name of fs.readdirSync(modules))
      if (name !== '.bin' && name !== metadata.name) {
        const source = path.join(modules, name);
        copyDependencyTree(source, path.join(staged, name));
      }
    if (metadata.name.startsWith('@')) fs.rmSync(path.join(staged, metadata.name), { recursive: true, force: true });
    const dependencyHash = fingerprint(temp, ['dependencies']);
    let preservedIncomplete;
    // Preserve an unreceipted tree verbatim. Never read, follow or delete its
    // unknown historical links. A substituted root itself is still refused.
    noLinks(deps);
    if (fs.existsSync(deps)) {
      const prior = fs.lstatSync(deps);
      check(prior.isDirectory(), 'DEPENDENCY_DRIFT', 'Incomplete dependencies are not a directory.');
      preservedIncomplete = 'incomplete-dependencies-' + token().slice(0, 16);
      check(sameIdentity(prior, fs.lstatSync(deps)), 'DEPENDENCY_DRIFT', 'Incomplete dependency identity changed.');
      fs.renameSync(deps, path.join(root, preservedIncomplete));
    }
    fs.renameSync(staged, deps);
    check(dependencyHash === fingerprint(root, ['dependencies']), 'DEPENDENCY_DRIFT', 'Prepared dependencies changed before publication.');
    const r = { version: 1, archiveHash, dependencyHash, ...(preservedIncomplete ? { preservedIncomplete } : {}) };
    writeJSON(receipt, r, true);
    return r;
  } finally {
    noLinks(temp);
    check(sameIdentity(tempIdentity, fs.lstatSync(temp)), 'DEPENDENCY_DRIFT', 'Package setup ownership changed; retained for inspection.');
    fs.rmSync(temp, { recursive: true, force: true });
  }
}
export function hydrateDependencies(profile, packageRoot) {
  const root = path.join(profile.taskStore, 'packages', hash(fs.readFileSync(profile.archive)));
  const r = readJSON(path.join(root, 'prepared.json'));
  check(r.dependencyHash === fingerprint(root, ['dependencies']), 'DEPENDENCY_DRIFT', 'Prepared package dependencies changed.');
  fs.cpSync(path.join(root, 'dependencies'), path.join(packageRoot, 'node_modules'), { recursive: true });
  return r;
}
export async function lifecycle(packageRoot, verb, session, env, workspace, { executable, pricingMap } = {}) {
  const args = [path.join(packageRoot, 'bin', 'hurry-up.mjs'), verb, '--host', session.host, '--scope', 'global', '--json'];
  if (verb === 'install') {
    args.push('--activation', session.activation, '--mode', session.mode);
    if (pricingMap) args.push('--pricing-map', pricingMap);
  }
  if (verb !== 'status' && verb !== 'verify') args.push('--yes');
  if (executable) args.push('--executable', executable);
  // The installer and its CLI discovery need no network; deny it on macOS.
  const c = offlineCommand(process.execPath, args),
    r = await command(c.executable, c.args, { cwd: workspace, env, wallMs: 60000, maxBytes: 1024 * 1024 });
  let value;
  try {
    value = JSON.parse(r.stdout);
  } catch {
    check(false, 'INSTALLER_OUTPUT', 'Packaged lifecycle command did not return the contracted JSON.', 1);
  }
  if (!(r.code === 0 && value.ok)) {
    // Keep which lifecycle step failed and the installer's own bounded code (for example uninstall:active when a root was left
    // pending), so the cell reports more than INSTALLER_FAILED. No installer message text is retained.
    const code = typeof value?.error?.code === 'string' && /^[a-z][a-z-]{0,39}$/.test(value.error.code) ? value.error.code : 'UNKNOWN';
    const error = new BenchError('INSTALLER_FAILED', `Packaged ${verb} failed: ${code}.`, r.code ?? 1);
    error.detail = { step: verb, code };
    throw error;
  }
  const result = value.results.find(x => x.host === session.host);
  check(result, 'INSTALLER_OUTPUT', 'Installer did not return the selected host.');
  return result;
}
export async function packageTest(repo, { archive } = {}) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'hurry-up-package-'));
  const env = environment(root);
  try {
    if (!archive) {
      const manager = process.env.npm_config_user_agent?.startsWith('npm/') ? 'npm' : 'pnpm';
      // Invoke the normal PATH command. Never bypass local package-manager wrappers.
      await requireCommand(
        manager,
        ['pack', manager === 'pnpm' ? '--config.ignore-scripts=true' : '--ignore-scripts', '--pack-destination', root],
        { cwd: repo, env: packageManagerEnv(env), wallMs: 120000, maxBytes: 2 * 1024 * 1024 }
      );
      archive = path.join(root, fs.readdirSync(root).find(x => x.endsWith('.tgz')) ?? 'missing.tgz');
    }
    const extracted = directory(path.join(root, 'unpacked'));
    const contents = unpackArchive(archive, extracted);
    check(readJSON(path.join(extracted, 'package.json')).name === '@slkiser/hurry-up', 'PACKAGE_NAME', 'Expected @slkiser/hurry-up.', 1);
    for (const file of contents.files)
      check(
        !/(?:^|\/)(?:prompt-exports|node_modules|\.env|auth\.json|record\.json|prepared\.json)(?:\/|$)/i.test(file),
        'PACKAGE_PRIVATE_FILE',
        'Archive contains private or generated material.'
      );
    const installed = await installArchive(archive, path.join(root, 'prefix'), env, {
      allowDownloads: true,
      store: path.join(root, 'package-store')
    });
    // Status discovers every installed CLI without network access.
    const c = offlineCommand(process.execPath, [
      path.join(installed.packageRoot, 'bin/hurry-up.mjs'),
      'status',
      '--host',
      'all',
      '--scope',
      'global',
      '--json'
    ]);
    const status = await command(c.executable, c.args, { cwd: root, env, wallMs: 60000 });
    let reported = null;
    try {
      reported = JSON.parse(status.stdout);
    } catch {}
    if (!(status.code === 0 && reported?.ok === true)) {
      // Say why: the installed CLI's own error (code and message) and the tail of what it wrote.
      const error = Object.assign(
        new Error(
          `Unpacked entry point failed outside the checkout: exit ${status.code}${reported?.error ? `, ${reported.error.code}: ${reported.error.message}` : ''}.`
        ),
        {
          code: 'ARCHIVE_EXECUTION',
          exitCode: 1,
          detail: {
            exitCode: status.code,
            watchdog: status.watchdog === true,
            error: reported?.error ?? null,
            stdout: status.stdout.slice(-1500),
            stderr: status.stderr.slice(-1500)
          }
        }
      );
      throw error;
    }
    return {
      version: 1,
      passed: true,
      archiveHash: contents.sha256,
      files: contents.files.length,
      evidenceLevel: 'deterministic',
      nativeDiscovery: false
    };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // A maintainer tool (CI): the failure is reported in full, with no credentials involved.
  packageTest(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), {
    archive: process.argv[2] === '--archive' ? process.argv[3] : undefined
  })
    .then(x => console.log(JSON.stringify(x, null, 2)))
    .catch(e => {
      console.error(
        JSON.stringify(
          {
            error: e.code ?? 'PACKAGE_FAILURE',
            message: `Package verification failed: ${e.message}`,
            detail: e.detail ?? null,
            stack: e.stack?.split('\n').slice(0, 6)
          },
          null,
          2
        )
      );
      process.exitCode = e.exitCode ?? 1;
    });
}
