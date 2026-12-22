#!/usr/bin/env node
// Reproducible isolated CLI copies for the bench, under the checkout's git-ignored
// .bench-local/cli/. Exact pins, idempotent and offline-first: network is used only with
// --allow-downloads. Package lifecycle scripts never run. Everyday CLI profiles are never touched.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { ignoredLocal } from '../../bench/util.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const fail = (code, message) => {
  throw Object.assign(new Error(message), { code });
};
// The only release-age exception this repo may ever request: the eight @earendil-works 1.0.0 packages of the Pi 1.0 graph,
// authorised by the maintainer on 2026-10-02 for the pinned Pi 1.0 test installs. Anything else is refused, and
// minimumReleaseAgeStrict stays on so any other too-new package still makes pnpm refuse the install.
export const PI_1_0_RELEASE_AGE_EXCEPTION = Object.freeze(
  ['pi-coding-agent', 'pi-agent-core', 'pi-ai', 'pi-tui', 'pi-codemode', 'pi-mcp', 'pi-telemetry', 'chord'].map(
    n => `@earendil-works/${n}@1.0.0`
  )
);
export const RELEASE_AGE_AUTHORISATION = 'maintainer-authorised 2026-10-02, @earendil-works/*@1.0.0 only (8 packages)';
export function releaseAgeException(list) {
  if (!list) return null;
  const entries = [
    ...new Set(
      String(list)
        .split(',')
        .map(x => x.trim())
        .filter(Boolean)
    )
  ].sort();
  const bad = entries.filter(e => !PI_1_0_RELEASE_AGE_EXCEPTION.includes(e));
  if (bad.length || !entries.length)
    fail(
      'RELEASE_AGE_EXCEPTION',
      `Only ${PI_1_0_RELEASE_AGE_EXCEPTION.join(', ')} may be excepted; refused: ${bad.join(', ') || '(empty)'}.`
    );
  return entries;
}
export const exceptionYaml = entries =>
  entries ? `minimumReleaseAgeExclude:\n${entries.map(e => `  - ${JSON.stringify(e)}`).join('\n')}\n` : '';
export function checkExceptionUnchanged(workspaceText, entries) {
  const listed = [...workspaceText.matchAll(/^\s+-\s+"?([^"\n]+)"?\s*$/gm)]
    .map(m => m[1])
    .filter(x => x.startsWith('@'))
    .sort();
  const block = /minimumReleaseAgeExclude/.test(workspaceText);
  if (!entries) return !block;
  return block && JSON.stringify(listed) === JSON.stringify([...entries].sort());
}

// Claude Code and OpenCode ship their native binary in a platform package that their wrapper's
// postinstall script copies into place. The platform package is installed and used directly,
// so no lifecycle script runs; the binary is the same published artifact. JavaScript CLIs use
// their package entry file directly (run with this Node), so the bench hashes the real entry.
const platform = `${process.platform === 'win32' ? 'win32' : process.platform}-${process.arch}`;
// The default copies follow the newest versions with checked contracts. Older copies below remain available for compatibility
// regressions, while these defaults keep new bench plans on current tested CLIs.
export const CURRENT_CLI_PINS = Object.freeze({
  codex: '0.177.3',
  claude: '2.1.346',
  opencode: '1.19.6',
  opencode2: '2.5.1',
  pi: '1.10.0',
  grok: '1.0.70'
});
export const NPM_CLIS = Object.freeze({
  codex: {
    version: CURRENT_CLI_PINS.codex,
    dependencies: { '@openai/codex': CURRENT_CLI_PINS.codex },
    executable: 'node_modules/@openai/codex/bin/codex.js'
  },
  // Keep historical copies alongside each current pin for compatibility checks.
  'codex-0.147.0': {
    version: '0.147.0',
    dependencies: { '@openai/codex': '0.147.0' },
    executable: 'node_modules/@openai/codex/bin/codex.js'
  },
  'codex-0.166.0': {
    version: '0.166.0',
    dependencies: { '@openai/codex': '0.166.0' },
    executable: 'node_modules/@openai/codex/bin/codex.js'
  },
  claude: {
    version: CURRENT_CLI_PINS.claude,
    dependencies: { [`@anthropic-ai/claude-code-${platform}`]: CURRENT_CLI_PINS.claude },
    executable: `node_modules/@anthropic-ai/claude-code-${platform}/claude`
  },
  'claude-2.1.316': {
    version: '2.1.316',
    dependencies: { [`@anthropic-ai/claude-code-${platform}`]: '2.1.316' },
    executable: `node_modules/@anthropic-ai/claude-code-${platform}/claude`
  },
  opencode: {
    version: CURRENT_CLI_PINS.opencode,
    dependencies: { [`opencode-${platform.replace('win32', 'windows')}`]: CURRENT_CLI_PINS.opencode },
    executable: `node_modules/opencode-${platform.replace('win32', 'windows')}/bin/opencode`
  },
  'opencode-1.19.4': {
    version: '1.19.4',
    dependencies: { [`opencode-${platform.replace('win32', 'windows')}`]: '1.19.4' },
    executable: `node_modules/opencode-${platform.replace('win32', 'windows')}/bin/opencode`
  },
  // OpenCode 2 (npm @opencode/cli; the same native-binary layout under @opencode/cli-<platform>).
  opencode2: {
    version: CURRENT_CLI_PINS.opencode2,
    dependencies: { [`@opencode/cli-${platform.replace('win32', 'windows')}`]: CURRENT_CLI_PINS.opencode2 },
    executable: `node_modules/@opencode/cli-${platform.replace('win32', 'windows')}/bin/opencode`
  },
  // The default copy (opencode2/, which the bench profiles use) is the newest checked version; the versioned copies are the
  // checked versions the native-loop test runs.
  'opencode2-2.1.4': {
    version: '2.1.4',
    dependencies: { [`@opencode/cli-${platform.replace('win32', 'windows')}`]: '2.1.4' },
    executable: `node_modules/@opencode/cli-${platform.replace('win32', 'windows')}/bin/opencode`
  },
  'opencode2-2.2.5': {
    version: '2.2.5',
    dependencies: { [`@opencode/cli-${platform.replace('win32', 'windows')}`]: '2.2.5' },
    executable: `node_modules/@opencode/cli-${platform.replace('win32', 'windows')}/bin/opencode`
  },
  pi: {
    version: CURRENT_CLI_PINS.pi,
    dependencies: { '@earendil-works/pi-coding-agent': CURRENT_CLI_PINS.pi },
    executable: 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js'
  },
  'pi-0.84.4': {
    version: '0.84.4',
    dependencies: { '@earendil-works/pi-coding-agent': '0.84.4' },
    executable: 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js'
  },
  // Pi 1.0.0 solo. Its own dependencies are caret ranges: the three sibling SDK packages are pinned to 1.0.0 (pnpm overrides).
  // pnpm's 1440-minute minimum release age (left unchanged) admits @earendil-works/*@1.0.0 from about 2026-10-03 19:15 UTC.
  'pi-1.0.0': {
    version: '1.0.0',
    dependencies: { '@earendil-works/pi-coding-agent': '1.0.0' },
    overrides: { '@earendil-works/pi-agent-core': '1.0.0', '@earendil-works/pi-ai': '1.0.0', '@earendil-works/pi-tui': '1.0.0' },
    executable: 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js'
  },
  // Pi 1.3.0, 1.4.0 and 1.5.0 solo; their sibling SDK packages are exact dependencies (no overrides needed).
  'pi-1.3.0': {
    version: '1.3.0',
    dependencies: { '@earendil-works/pi-coding-agent': '1.3.0' },
    executable: 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js'
  },
  'pi-1.4.0': {
    version: '1.4.0',
    dependencies: { '@earendil-works/pi-coding-agent': '1.4.0' },
    executable: 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js'
  },
  'pi-1.5.0': {
    version: '1.5.0',
    dependencies: { '@earendil-works/pi-coding-agent': '1.5.0' },
    executable: 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js'
  }
});
// Grok Build ships as a signed native binary (x.ai/cli/grok-<version>-<platform>, gzip variant), not an npm package. Pinned by
// exact version and SHA-256 of the decompressed binary; a platform without a recorded checksum is refused, never trusted.
// Grok 1.0.60's and 1.0.70's binaries match the ones in the signed npm package @xai-official/grok-darwin-arm64 (1.0.70's is
// brotli-compressed there) and in the installer's artifact store, storage.googleapis.com/grok-build-public-artifacts/cli.
// Antigravity CLI is not here: its installer serves only the latest build (agy/<version>/antigravity is installed by hand).
export const BINARY_CLIS = Object.freeze({
  grok: {
    versions: {
      '1.0.70': { 'macos-aarch64': '5c8a688251bf61e35370b828b6a353b0a20fcc3f64000de8a91d426039f29cec' },
      '1.0.60': { 'macos-aarch64': '980fad1dcb3770101cf05ce1b53fceea2c4706a6957a4fb9000a1c053a1c0252' },
      '1.0.45': { 'macos-aarch64': '7c850a97f900fee60b4cbe6b4aa2d873a0ceec9d11430e3a7917728e8c6091e1' },
      '1.0.44': { 'macos-aarch64': 'b637a934c22ee480cc133a783712f5abd845ae87f7b0aa646c220af3d67f7c28' }
    },
    url: (version, target) => `https://x.ai/cli/grok-${version}-${target}.gz`
  }
});
const binaryTarget = `${process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : process.platform}-${process.arch === 'arm64' ? 'aarch64' : process.arch === 'x64' ? 'x86_64' : process.arch}`;
function sha256(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}
async function installBinary(root, host, spec, allowDownloads) {
  const dir = path.join(root, host),
    out = {};
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const [version, pins] of Object.entries(spec.versions)) {
    const expected = pins[binaryTarget],
      file = path.join(dir, `${host}-${version}`);
    if (!expected)
      throw Object.assign(new Error(`${host} ${version}: no pinned checksum for ${binaryTarget}.`), { code: 'UNPINNED_PLATFORM' });
    let reused = fs.existsSync(file) && sha256(file) === expected;
    if (!reused) {
      if (!allowDownloads)
        throw Object.assign(new Error(`${host} ${version}: the pinned binary is missing; rerun with --allow-downloads.`), {
          code: 'OFFLINE_CACHE_MISSING'
        });
      const response = await fetch(spec.url(version, binaryTarget), { redirect: 'follow' });
      if (!response.ok)
        throw Object.assign(new Error(`${host} ${version}: download failed (${response.status}).`), { code: 'INSTALL_FAILED' });
      const raw = Buffer.from(await response.arrayBuffer()),
        bytes = gunzipSync(raw),
        temp = file + '.tmp';
      fs.writeFileSync(temp, bytes, { mode: 0o700 });
      if (sha256(temp) !== expected) {
        fs.rmSync(temp, { force: true });
        throw Object.assign(new Error(`${host} ${version}: checksum mismatch; not installed.`), { code: 'CHECKSUM_MISMATCH' });
      }
      fs.renameSync(temp, file);
    }
    out[`${host}-${version}`] = { version, executable: file, reused };
  }
  return out;
}
function run(command, args, { cwd, env = {}, allowFailure = false } = {}) {
  const r = spawnSync(command, args, {
    cwd,
    env: { ...process.env, COREPACK_ENABLE_NETWORK: '0', COREPACK_DEFAULT_TO_LATEST: '0', ...env },
    encoding: 'utf8',
    timeout: 900000,
    maxBuffer: 16 * 1024 * 1024
  });
  if (!allowFailure && r.status !== 0)
    throw Object.assign(
      new Error(`${path.basename(command)} ${args[0]} failed: ${(r.stderr || r.stdout || '').trim().split('\n').slice(-3).join(' | ')}`),
      { code: 'INSTALL_FAILED' }
    );
  return r;
}
function installed(dir, name, version) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'node_modules', name, 'package.json'), 'utf8')).version === version;
  } catch {
    return false;
  }
}
export async function installBenchClis({
  root = path.join(REPO, '.bench-local', 'cli'),
  allowDownloads = false,
  only,
  exception = null
} = {}) {
  // The maintainer-authorised release-age exception applies only to the pi-1.0.0 copy.
  if (exception && !(only && only.length === 1 && only[0] === 'pi-1.0.0'))
    throw Object.assign(new Error('The release-age exception may only be used with --only=pi-1.0.0.'), { code: 'RELEASE_AGE_EXCEPTION' });
  if (root.startsWith(REPO + path.sep))
    if (!ignoredLocal(REPO, '.bench-local'))
      throw Object.assign(new Error('.bench-local/ is not ignored by this checkout.'), { code: 'NOT_IGNORED' });
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const store = path.join(root, '.pnpm-store'),
    cache = path.join(root, '.pnpm-cache'),
    report = { root, clis: {} };
  for (const [host, spec] of Object.entries(NPM_CLIS)) {
    if (only && !only.includes(host)) continue;
    const dir = path.join(root, host);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: `bench-cli-${host}`, private: true, dependencies: spec.dependencies }, null, 2) + '\n'
    );
    // pnpm 11 reads these from the workspace file (older versions from .npmrc): keep the store and
    // metadata cache inside .bench-local so the user's global pnpm store is never used.
    const overrides = spec.overrides
      ? `overrides:\n${Object.entries(spec.overrides)
          .map(([n, v]) => `  ${JSON.stringify(n)}: ${JSON.stringify(v)}`)
          .join('\n')}\n`
      : '';
    // minimumReleaseAgeStrict: pnpm 11 otherwise adds too-new packages to minimumReleaseAgeExclude by itself and installs them.
    fs.writeFileSync(
      path.join(dir, 'pnpm-workspace.yaml'),
      `nodeLinker: hoisted\nstoreDir: ${JSON.stringify(store)}\ncacheDir: ${JSON.stringify(cache)}\nignoreScripts: true\nminimumReleaseAgeStrict: true\n${exceptionYaml(host === 'pi-1.0.0' ? exception : null)}${overrides}`
    );
    fs.writeFileSync(path.join(dir, '.npmrc'), `node-linker=hoisted\nstore-dir=${store}\ncache-dir=${cache}\nignore-scripts=true\n`);
    const modules = path.join(dir, 'node_modules', '.modules.yaml'),
      ownStore = fs.existsSync(modules) && fs.readFileSync(modules, 'utf8').includes(JSON.stringify(path.join(store, 'v11')).slice(1, -1));
    const ready =
      ownStore &&
      Object.entries({ ...spec.dependencies, ...spec.overrides }).every(([n, v]) => installed(dir, n, v)) &&
      fs.existsSync(path.join(dir, spec.executable));
    if (!ready) fs.rmSync(path.join(dir, 'node_modules'), { recursive: true, force: true });
    if (!ready) {
      const offline = run('pnpm', ['install', '--ignore-scripts', '--offline', '--prod'], { cwd: dir, allowFailure: true });
      if (offline.status !== 0) {
        if (!allowDownloads)
          throw Object.assign(new Error(`${host}: offline install needs the registry; rerun with --allow-downloads.`), {
            code: 'OFFLINE_CACHE_MISSING'
          });
        run('pnpm', ['install', '--ignore-scripts', '--prod'], { cwd: dir });
      }
    }
    const ex = host === 'pi-1.0.0' ? exception : null;
    if (!checkExceptionUnchanged(fs.readFileSync(path.join(dir, 'pnpm-workspace.yaml'), 'utf8'), ex)) {
      fs.rmSync(path.join(dir, 'node_modules'), { recursive: true, force: true });
      throw Object.assign(new Error(`${host}: pnpm recorded release-age exclusions beyond the authorised list; the install was removed.`), {
        code: 'INSTALL_REFUSED'
      });
    }
    if (ex)
      fs.writeFileSync(
        path.join(dir, 'RELEASE-AGE-EXCEPTION.json'),
        JSON.stringify({ packages: ex, authorisation: RELEASE_AGE_AUTHORISATION }, null, 2) + '\n'
      );
    report.clis[host] = {
      version: spec.version,
      executable: path.join(dir, spec.executable),
      reused: ready,
      ...(ex ? { releaseAgeException: ex } : {})
    };
  }
  for (const [host, spec] of Object.entries(BINARY_CLIS))
    if (!only || only.includes(host)) Object.assign(report.clis, await installBinary(root, host, spec, allowDownloads));
  return report;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2),
    allowDownloads = args.includes('--allow-downloads'),
    only = args
      .find(a => a.startsWith('--only='))
      ?.slice(7)
      .split(',');
  const ex = args.find(a => a.startsWith('--release-age-exception='))?.slice(24);
  Promise.resolve()
    .then(() => installBenchClis({ allowDownloads, only, exception: ex ? releaseAgeException(ex) : null }))
    .then(
      r => console.log(JSON.stringify(r, null, 2)),
      e => {
        console.error(JSON.stringify({ ok: false, code: e.code ?? 'INSTALL_FAILED', message: e.message }));
        process.exitCode = 1;
      }
    );
}
