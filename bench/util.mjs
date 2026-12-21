import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export class BenchError extends Error {
  constructor(code, message, exitCode = 4) {
    super(message);
    this.code = code;
    this.exitCode = exitCode;
  }
}
export function check(ok, code, message, exitCode = 4) {
  if (!ok) throw new BenchError(code, message, exitCode);
}
export function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object')
    return (
      '{' +
      Object.keys(value)
        .sort()
        .map(k => JSON.stringify(k) + ':' + canonical(value[k]))
        .join(',') +
      '}'
    );
  return JSON.stringify(value);
}
export const hash = value =>
  crypto
    .createHash('sha256')
    .update(typeof value === 'string' || Buffer.isBuffer(value) ? value : canonical(value))
    .digest('hex');
export const token = () => crypto.randomBytes(24).toString('hex');
export function readJSON(file, max = 16 * 1024 * 1024) {
  const s = fs.lstatSync(file);
  check(s.isFile() && !s.isSymbolicLink() && s.size <= max, 'UNSAFE_FILE', 'Expected a bounded regular file.');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
export function noLinks(target) {
  let current = path.resolve(target);
  for (;;) {
    if (fs.existsSync(current))
      check(!fs.lstatSync(current).isSymbolicLink(), 'LINK_PATH', 'A mutable path contains a symbolic link or junction.');
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
}
export function directory(target) {
  noLinks(target);
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  noLinks(target);
  return target;
}
export function writeJSON(file, value, exclusive = false) {
  directory(path.dirname(file));
  if (exclusive) {
    fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    return;
  }
  noLinks(file);
  const tmp = file + '.' + token() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  fs.renameSync(tmp, file);
}
export function fingerprint(
  root,
  names = ['src', 'integrations', 'installer', 'bin', 'skills', 'bench', 'package.json', 'pnpm-lock.yaml']
) {
  const entries = [];
  function walk(file, relative) {
    const stat = fs.lstatSync(file);
    check(!stat.isSymbolicLink(), 'BUILD_LINK', 'Build inputs must not contain links.');
    if (stat.isDirectory()) for (const name of fs.readdirSync(file).sort()) walk(path.join(file, name), relative + '/' + name);
    else if (stat.isFile()) entries.push([relative, hash(fs.readFileSync(file))]);
  }
  for (const name of names) if (fs.existsSync(path.join(root, name))) walk(path.join(root, name), name);
  return hash(entries);
}
// True only when the checkout's own .gitignore ignores `<name>/` at its root and no later
// line negates it. Read directly, so the check does not depend on git being installed.
export function ignoredLocal(repo, name) {
  const file = path.join(repo, '.gitignore');
  if (!fs.existsSync(file)) return false;
  let ignored = false;
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (line === `${name}/` || line === `/${name}/`) ignored = true;
    else if (line.startsWith('!') && line.slice(1).replace(/^\//, '').startsWith(name)) ignored = false;
  }
  return ignored;
}
// Local bench material may live outside the repository, or strictly under its ignored
// `.bench-local/` folder. Every other in-repository path is refused; links are refused.
export function external(file, repo) {
  const root = fs.realpathSync(repo),
    absolute = path.resolve(file),
    rel = path.relative(root, absolute),
    parts = rel.split(path.sep);
  const outside = rel.startsWith('..' + path.sep) || path.isAbsolute(rel);
  const local =
    !outside && parts.length > 1 && parts[0] === '.bench-local' && parts.every(p => p && p !== '..') && ignoredLocal(root, '.bench-local');
  check(
    outside || local,
    'EXTERNAL_REQUIRED',
    'Profiles, plans, task stores, and evidence must be outside the repository or under its git-ignored .bench-local/ folder.',
    64
  );
  noLinks(absolute);
  return absolute;
}
export function integer(n, min, max, name) {
  check(Number.isSafeInteger(n) && n >= min && n <= max, 'INVALID_PROFILE', `Invalid ${name}.`, 64);
  return n;
}
export function closed(value, keys, label) {
  check(value && typeof value === 'object' && !Array.isArray(value), 'INVALID_PROFILE', `Invalid ${label}.`, 64);
  for (const key of Object.keys(value)) check(keys.includes(key), 'UNKNOWN_FIELD', `Unknown ${label} field: ${key}.`, 64);
}
export const platform = () => ({ os: process.platform, arch: process.arch, node: process.versions.node });
