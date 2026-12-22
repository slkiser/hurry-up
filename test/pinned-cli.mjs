import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, basename, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// One set of pinned copies per clone: in a linked git worktree, .bench-local is the main checkout's.
const REPO = dirname(dirname(fileURLToPath(import.meta.url)));
const common = spawnSync('git', ['-C', REPO, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
  encoding: 'utf8'
}).stdout?.trim();
const MAIN = common && basename(common) === '.git' ? dirname(common) : REPO;
export const pinnedCLI = (...parts) => join(MAIN, '.bench-local', 'cli', ...parts);

// An unversioned directory may still hold the previous default. Check the
// installed package itself before attributing a native result to a version.
export function pinnedPackage(host, version, name, base = pinnedCLI()) {
  for (const copy of [host + '-' + version, host]) {
    const dir = join(base, copy, 'node_modules', name),
      manifest = join(dir, 'package.json');
    if (existsSync(manifest) && JSON.parse(readFileSync(manifest, 'utf8')).version === version) return dir;
  }
  return null;
}
