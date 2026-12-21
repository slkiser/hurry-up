import assert from 'node:assert/strict';
import { cpSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));

export function copyProduct(source) {
  mkdirSync(source, { recursive: true });
  for (const name of ['src', 'integrations', 'installer', 'bin', 'skills', 'bench', 'package.json'])
    cpSync(join(root, name), join(source, name), { recursive: true });
  assert.ok(statSync(join(source, 'integrations'), { throwIfNoEntry: false })?.isDirectory(), 'fixture must include integrations');
}
