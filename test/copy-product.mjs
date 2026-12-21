import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));

// Copy link targets so the fixture is self-contained and needs no Windows symlink privileges.
function copyEntry(from, to, ancestors = new Set()) {
  const stat = statSync(from);
  if (stat.isFile()) return copyFileSync(from, to);
  assert.ok(stat.isDirectory(), `unsupported fixture entry: ${from}`);

  const key = `${stat.dev}:${stat.ino}`;
  assert.ok(!ancestors.has(key), `circular fixture link: ${from}`);
  ancestors.add(key);
  mkdirSync(to, { recursive: true });
  const entries = readdirSync(from, { withFileTypes: true });
  for (const name of entries.map(entry => entry.name).sort()) copyEntry(join(from, name), join(to, name), ancestors);
  ancestors.delete(key);
}

export function copyProduct(source) {
  mkdirSync(source, { recursive: true });
  for (const name of ['src', 'integrations', 'installer', 'bin', 'skills', 'bench', 'package.json'])
    copyEntry(join(root, name), join(source, name));
  assert.ok(statSync(join(source, 'integrations'), { throwIfNoEntry: false })?.isDirectory(), 'fixture must include integrations');
  assert.ok(statSync(join(source, 'package.json'), { throwIfNoEntry: false })?.isFile(), 'fixture must include package.json');
}
