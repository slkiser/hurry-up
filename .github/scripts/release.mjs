// @ts-check
import { existsSync, readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

/**
 * @param {{name: string, version: string, packageManager: string}} root
 * @param {{name: string, version: string, dependencies: Record<string, string>}} wrapper
 * @param {string} requestedTag
 * @param {string} pnpmVersion
 */
export function validateRelease(root, wrapper, requestedTag, pnpmVersion) {
  if (root.packageManager !== `pnpm@${pnpmVersion}`) throw new Error(`Expected ${root.packageManager}, got pnpm@${pnpmVersion}`);
  if (root.name !== '@slkiser/hurry-up' || wrapper.name !== 'hurry-up') throw new Error('Unexpected release package names');
  const { version } = root;
  if (wrapper.version !== version || wrapper.dependencies?.[root.name] !== version) {
    throw new Error(`Wrapper version and dependency on ${root.name} must both equal ${version}`);
  }

  // Use canonical npm versions only. Build metadata does not distinguish registry versions.
  const tag = requestedTag || `v${version}`;
  const match = /^v(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}(?:-([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*))?$/.exec(tag);
  const prerelease = match?.[1];
  if (tag !== `v${version}` || !match || prerelease?.split('.').some(id => /^0\d+$/.test(id))) {
    throw new Error(`Expected a valid release tag v${version}, got ${tag}`);
  }
  return { tag, prerelease: Boolean(prerelease) };
}

/** @param {string} changelog @param {string} version */
export function releaseNotes(changelog, version) {
  const lines = changelog.split(/\r?\n/);
  const start = lines.findIndex(line => line.trimEnd() === `## ${version}`);
  if (start === -1) return '';
  const body = lines.slice(start + 1);
  const end = body.findIndex(line => /^#{1,2}\s/.test(line));
  return body
    .slice(0, end === -1 ? undefined : end)
    .join('\n')
    .trim();
}

/**
 * A published version is immutable. If metadata arrives first, wait for the
 * tarball instead of trying to publish that version a second time.
 * @param {string} name
 * @param {string} version
 * @param {typeof fetch} [request]
 * @param {AbortSignal} [signal]
 */
export async function registryStatus(name, version, request = fetch, signal = AbortSignal.timeout(10000)) {
  const url = `https://registry.npmjs.org/${name.replace('/', '%2F')}/${version}`;
  const response = await request(url, { signal });
  if (response.status === 404) return 'missing';
  if (response.status !== 200) throw new Error(`Registry returned HTTP ${response.status} for ${name}@${version}`);
  const metadata = await response.json();
  if (metadata.name !== name || metadata.version !== version || !metadata.dist?.tarball) {
    throw new Error(`Unexpected registry metadata for ${name}@${version}`);
  }
  const archive = await request(metadata.dist.tarball, { method: 'HEAD', signal });
  return archive.status === 200 ? 'ready' : 'pending';
}

/**
 * @param {string} name
 * @param {string} version
 * @param {{request?: typeof fetch, timeoutMs?: number, intervalMs?: number}} [options]
 */
export async function waitForRegistry(name, version, { request = fetch, timeoutMs = 180000, intervalMs = 5000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      const signal = AbortSignal.timeout(Math.min(10000, deadline - Date.now()));
      last = await registryStatus(name, version, request, signal);
      if (last === 'ready') return;
    } catch (error) {
      last = error;
    }
    const remaining = deadline - Date.now();
    if (remaining > 0) await sleep(Math.min(intervalMs, remaining));
  }
  throw new Error(`Timed out waiting for ${name}@${version} metadata and tarball (${last})`);
}

if (import.meta.main) {
  const [command, arg, value] = process.argv.slice(2);
  if (command === 'validate') {
    const root = JSON.parse(readFileSync('package.json', 'utf8'));
    const wrapper = JSON.parse(readFileSync('packages/hurry-up/package.json', 'utf8'));
    const { tag, prerelease } = validateRelease(root, wrapper, arg, value);
    console.log(`TAG=${tag}\nPRERELEASE=${prerelease}`);
  } else if (command === 'notes') {
    const file = 'docs/CHANGELOG.md';
    if (existsSync(file)) process.stdout.write(releaseNotes(readFileSync(file, 'utf8'), arg.slice(1)));
  } else if (command === 'status') {
    console.log(await registryStatus(arg, value.slice(1)));
  } else if (command === 'wait') {
    await waitForRegistry(arg, value.slice(1));
  } else {
    throw new Error('Expected validate, notes, status or wait');
  }
}
