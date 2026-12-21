// @ts-check
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { check } from './value.mjs';
import { limitsFromCap } from './intent.mjs';
import { read } from './store.mjs';

/**
 * @typedef {{enabled: boolean, sameErrorLimit: number}} LoopGuard
 * @typedef {{timeMs?: number, cost?: number, mode?: string, persistent?: boolean, alwaysOn?: boolean}} DefaultCap
 * @typedef {{wrapUpReservePct: number, defaultCap: DefaultCap | null, disabledPaths: readonly string[], loopGuard: LoopGuard}} UserConfig
 */
export const USER_DEFAULTS = Object.freeze({
  wrapUpReservePct: 10,
  defaultCap: null,
  disabledPaths: Object.freeze([]),
  loopGuard: Object.freeze({ enabled: true, sameErrorLimit: 4 })
});
const PROJECT_KEYS = ['wrapUpReservePct', 'defaultCap', 'loopGuard'];

/**
 * @param {unknown} raw
 * @param {string[]} keys
 * @returns {asserts raw is Record<string, unknown>}
 */
function settings(raw, keys) {
  check(
    raw && typeof raw === 'object' && !Array.isArray(raw) && Object.keys(raw).every(k => keys.includes(k)),
    'config',
    'Expected an object with supported Hurry Up settings.'
  );
}

/**
 * @param {unknown} raw
 * @param {LoopGuard} [base]
 * @returns {LoopGuard}
 */
export function validateLoopGuard(raw, base = USER_DEFAULTS.loopGuard) {
  settings(raw, Object.keys(base));
  const guard = { ...base, ...raw };
  check(
    typeof guard.enabled === 'boolean' && Number.isInteger(guard.sameErrorLimit) && guard.sameErrorLimit >= 2 && guard.sameErrorLimit <= 20,
    'config',
    'Loop guard needs a boolean enabled flag and an integer sameErrorLimit from 2 to 20.'
  );
  return guard;
}

/**
 * @param {unknown} raw
 * @param {UserConfig} base
 * @param {string[]} keys
 * @returns {UserConfig}
 */
function merge(raw, base, keys) {
  settings(raw, keys);
  const next = { ...base, ...raw };
  check(
    Number.isFinite(next.wrapUpReservePct) && next.wrapUpReservePct >= 0 && next.wrapUpReservePct <= 50,
    'config',
    'The wrap-up reserve must be between 0 and 50 percent.'
  );
  if (next.defaultCap !== null) {
    settings(next.defaultCap, ['timeMs', 'cost', 'mode', 'persistent', 'alwaysOn']);
    next.defaultCap = { ...base.defaultCap, ...next.defaultCap };
    limitsFromCap(next.defaultCap);
  }
  next.loopGuard = validateLoopGuard(next.loopGuard, base.loopGuard);
  return next;
}
/** @param {unknown} raw */
export function validateUserConfig(raw) {
  const user = merge(raw, USER_DEFAULTS, Object.keys(USER_DEFAULTS));
  const paths = Array.isArray(user.disabledPaths) ? [...user.disabledPaths] : null;
  check(
    paths && paths.every(path => typeof path === 'string' && !path.includes('\0') && (isAbsolute(path) || /^~(?:[\\/]|$)/.test(path))),
    'config',
    'disabledPaths must be an array of absolute or home-relative paths.'
  );
  user.disabledPaths = Object.freeze(paths);
  return user;
}

// Resolve the existing prefix even when a workspace or a directory inside it has not been created yet.
/** @param {string} path */
export function canonicalPath(path) {
  const full = resolve(path);
  for (let dir = full; ; dir = dirname(dir)) {
    try {
      const real = (realpathSync.native ?? realpathSync)(dir);
      return resolve(real, relative(dir, full));
    } catch {
      if (dir === dirname(dir)) return full;
    }
  }
}

// Git's two small pointer files are optional. Never read a directory, follow a file link or wait on a pipe.
/** @param {string} path */
function gitPointer(path, info = lstatSync(path)) {
  if (!info.isFile()) return null;
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || !stat.size || stat.size > 4096) return null;
    const buffer = Buffer.alloc(stat.size);
    if (readSync(fd, buffer) !== stat.size) return null;
    const value = buffer.toString('utf8').trimEnd();
    return /[\0\r\n]/.test(value) ? null : value;
  } finally {
    closeSync(fd);
  }
}

/** @param {string} start */
function worktreePaths(start, includeMain = false) {
  try {
    for (let dir = start; ; dir = dirname(dir)) {
      const file = join(dir, '.git');
      const info = lstatSync(file, { throwIfNoEntry: false });
      if (info) {
        if (includeMain && info.isDirectory()) return [canonicalPath(file)];
        const target = gitPointer(file, info)?.match(/^gitdir:\s+(.+)$/);
        if (!target) break;
        const gitDir = resolve(dir, target[1]);
        const pointer = gitPointer(join(gitDir, 'commondir'));
        if (!pointer) break;
        const common = canonicalPath(resolve(gitDir, pointer));
        const name = basename(common);
        return (process.platform === 'win32' ? name.toLowerCase() : name) === '.git' ? [common, dirname(common)] : [common];
      }
      if (dir === dirname(dir)) break;
    }
  } catch {
    // Missing or unreadable Git metadata leaves the workspace itself available for matching.
  }
  return [];
}

/** @param {unknown} cwd */
export function gitCommonDirectory(cwd) {
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) return null;
  const [common] = worktreePaths(canonicalPath(cwd), true);
  if (!common) return null;
  try {
    return lstatSync(common).isDirectory() && lstatSync(join(common, 'objects')).isDirectory() && gitPointer(join(common, 'HEAD'))
      ? common
      : null;
  } catch {
    return null;
  }
}

/**
 * @param {Iterable<unknown>} candidates
 * @param {readonly string[]} disabledPaths
 */
export function isPathDisabled(candidates, disabledPaths, { homeDir = homedir() } = {}) {
  if (!disabledPaths.length) return false;
  const paths = new Set();
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || !candidate) continue;
    const path = resolve(candidate);
    const real = canonicalPath(path);
    paths.add(path).add(real);
    for (const repo of worktreePaths(real)) paths.add(repo);
  }
  return disabledPaths.some(entry => {
    const path = entry === '~' ? homeDir : entry.startsWith('~') ? join(homeDir, entry.slice(2)) : resolve(entry);
    for (const base of new Set([path, canonicalPath(path)])) {
      for (const candidate of paths) {
        const rel = relative(base, candidate);
        if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)) return true;
      }
    }
    return false;
  });
}

const MAX_CONFIG_BYTES = 256 * 1024;
/**
 * @param {string} path
 * @returns {unknown}
 */
function readSettings(path) {
  let raw;
  try {
    raw = read(path, MAX_CONFIG_BYTES);
  } catch (error) {
    if (/** @type {{name?: unknown} | null | undefined} */ (error)?.name === 'GuardError') throw error;
    check(false, 'config', 'Cannot read Hurry Up settings. Check file access at ' + path);
  }
  if (raw === null) return {};
  try {
    return JSON.parse(raw);
  } catch {
    check(false, 'config', 'Cannot read Hurry Up settings. Check JSON syntax at ' + path);
  }
}

/** @param {{homeDir?: string, projectDir?: string, env?: NodeJS.ProcessEnv}} [options] */
export function loadUserConfig({ homeDir = homedir(), projectDir, env = process.env } = {}) {
  const directory = env.HURRY_UP_CONFIG_HOME || join(homeDir, '.hurry-up');
  const user = validateUserConfig(readSettings(join(directory, 'config.json')));
  return projectDir ? loadProjectConfig(projectDir, user) : user;
}

/**
 * @param {string} projectDir
 * @param {UserConfig} user
 */
export function loadProjectConfig(projectDir, user) {
  return merge(readSettings(join(projectDir, '.hurry-up.json')), user, PROJECT_KEYS);
}

/** @param {unknown} userConfig */
export function toCoreOptions(userConfig) {
  const { wrapUpReservePct, loopGuard } = validateUserConfig(userConfig);
  return { wrapUpReserveFraction: wrapUpReservePct / 100, loopGuard };
}
