// A temporary directory that Hurry Up itself created (src/store.mjs privateDirectory), for tests that hand it to product code
// as an installation or state directory. On Windows a plain temp folder inherits its parent's rules and is not private, so the
// product rightly refuses it; one made through privateDirectory carries the private ACL, as in real use.
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { privateDirectories } from '../src/store.mjs';

const made = new Set();
process.once('exit', () => {
  for (const base of made)
    try {
      rmSync(base, { recursive: true, force: true });
    } catch {
      /* Best effort. */
    }
});
export const RUNTIME_SUBDIRS = Object.freeze(['load-lock', 'runtime/turns', 'runtime/bindings', 'runtime/observation-lock']);
export function privateTemp(prefix, subdirs = []) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  made.add(base);
  const root = join(base, 'h');
  privateDirectories([root, ...subdirs.map(sub => join(root, sub))]);
  return root;
}
