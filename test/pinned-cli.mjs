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
