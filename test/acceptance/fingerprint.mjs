import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, lstatSync, existsSync } from 'node:fs';
import path from 'node:path';

const digest = value => createHash('sha256').update(value).digest('hex');

// Content, not a clean-tree assertion or HEAD alone, identifies the checked code.
export function codeFingerprint(root) {
  const files = [];
  function walk(relative) {
    if (relative === 'packages/hurry-up/node_modules') return;
    const full = path.join(root, relative),
      stat = lstatSync(full);
    if (stat.isSymbolicLink()) throw new Error('Acceptance input contains a symbolic link.');
    if (stat.isDirectory()) for (const item of readdirSync(full).sort()) walk(`${relative}/${item}`);
    else if (stat.isFile()) files.push([relative, digest(readFileSync(full))]);
    else throw new Error('Acceptance input is not a regular file.');
  }
  for (const item of [
    'src',
    'integrations',
    'installer',
    'bin',
    'packages/hurry-up',
    'skills',
    'bench',
    'test',
    '.github',
    'package.json',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    'vite.config.mjs',
    'tsconfig.json',
    'docs',
    'README.md',
    '.gitignore',
    '.gitattributes',
    'LICENSE'
  ])
    if (existsSync(path.join(root, item))) walk(item);
  return digest(JSON.stringify(files));
}
