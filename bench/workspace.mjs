import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { directory, check, hash, noLinks, readJSON, token, writeJSON } from './util.mjs';
import { alive, processIdentity, terminate } from './process.mjs';

export function environment(root, parent = process.env) {
  const env = {};
  for (const k of ['PATH', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'ComSpec', 'COMSPEC', 'PATHEXT', 'LANG', 'LC_ALL'])
    if (parent[k]) env[k] = parent[k];
  const paths = {
    HOME: 'home',
    USERPROFILE: 'home',
    XDG_CONFIG_HOME: 'config',
    XDG_DATA_HOME: 'data',
    XDG_CACHE_HOME: 'cache',
    XDG_STATE_HOME: 'state',
    APPDATA: 'appdata',
    LOCALAPPDATA: 'localappdata',
    TEMP: 'tmp',
    TMP: 'tmp',
    TMPDIR: 'tmp',
    CODEX_HOME: 'home/.codex',
    CLAUDE_CONFIG_DIR: 'home/.claude',
    OPENCODE_CONFIG_DIR: 'config/opencode',
    PI_CODING_AGENT_DIR: 'home/.pi/agent',
    GROK_HOME: 'home/.grok',
    npm_config_cache: 'cache/npm',
    UV_CACHE_DIR: 'cache/uv',
    PIP_CACHE_DIR: 'cache/pip'
  };
  for (const [key, relative] of Object.entries(paths)) env[key] = directory(path.join(root, relative));
  // Hurry Up's own state directory is named, never made here: Hurry Up creates it private (on Windows a folder it did not make
  // is not private, and the product rightly refuses it).
  env.HURRYUP_HOME = path.join(root, 'state', 'hurry-up');
  Object.assign(env, {
    NO_COLOR: '1',
    CI: '1',
    DISABLE_AUTOUPDATER: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(root, 'home', '.gitconfig'),
    GIT_TERMINAL_PROMPT: '0',
    PYTHONNOUSERSITE: '1'
  });
  return env;
}
// Only for package-manager commands the supervisor runs, never a CLI-under-test env. The redirected
// HOME/LOCALAPPDATA hides cached Corepack and Vite+ binaries; reuse the local cache and fail closed
// instead of downloading one.
export function packageManagerEnv(env, parent = process.env, platform = process.platform, exists = fs.existsSync) {
  const home =
    parent.COREPACK_HOME ??
    (platform === 'win32'
      ? path.join(parent.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'node', 'corepack')
      : path.join(parent.XDG_CACHE_HOME ?? path.join(parent.HOME ?? os.homedir(), '.cache'), 'node', 'corepack'));
  const vp = {};
  if (parent.VP_HOME) {
    vp.VP_HOME = parent.VP_HOME;
  } else if (parent.VP_BIN_DIR && parent.VP_DATA_DIR && parent.VP_CACHE_DIR) {
    vp.VP_BIN_DIR = parent.VP_BIN_DIR;
    vp.VP_DATA_DIR = parent.VP_DATA_DIR;
    vp.VP_CACHE_DIR = parent.VP_CACHE_DIR;
  } else {
    const vpHome = path.join(platform === 'win32' ? (parent.USERPROFILE ?? os.homedir()) : (parent.HOME ?? os.homedir()), '.vite-plus');
    if (exists(path.join(vpHome, 'current'))) {
      vp.VP_HOME = vpHome;
    } else if (platform === 'win32') {
      const base = path.join(parent.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'vite-plus');
      const data = path.join(base, 'data');
      if (exists(data)) {
        vp.VP_BIN_DIR = path.join(base, 'bin');
        vp.VP_DATA_DIR = data;
        vp.VP_CACHE_DIR = path.join(base, 'cache');
      }
    } else {
      const data = path.join(parent.XDG_DATA_HOME ?? path.join(parent.HOME ?? os.homedir(), '.local', 'share'), 'vite-plus');
      if (exists(data)) {
        vp.VP_BIN_DIR = path.join(data, 'bin');
        vp.VP_DATA_DIR = data;
        vp.VP_CACHE_DIR = path.join(parent.XDG_CACHE_HOME ?? path.join(parent.HOME ?? os.homedir(), '.cache'), 'vite-plus');
      }
    }
  }
  return {
    ...env,
    ...vp,
    COREPACK_HOME: home,
    COREPACK_ENABLE_NETWORK: '0',
    COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
    COREPACK_ENABLE_AUTO_PIN: '0'
  };
}
function fileIdentity(file) {
  const s = fs.lstatSync(file);
  return { dev: s.dev, ino: s.ino };
}
function linkIdentity(file) {
  const s = fs.lstatSync(file);
  check(s.isSymbolicLink(), 'WORKSPACE_LINK', 'Expected a recorded link, not a replacement file.');
  return { dev: s.dev, ino: s.ino, birthtimeMs: s.birthtimeMs, ctimeMs: s.ctimeMs };
}
function walkSafe(root, links = {}, identities = {}) {
  noLinks(root);
  for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
    const file = path.join(root, ent.name);
    const st = fs.lstatSync(file);
    if (Object.hasOwn(links, file)) check(st.isSymbolicLink(), 'WORKSPACE_LINK', 'A recorded link was replaced.');
    if (st.isSymbolicLink()) {
      check(
        links[file] === fs.readlinkSync(file) && identities[file] && hash(identities[file]) === hash(linkIdentity(file)),
        'WORKSPACE_LINK',
        'Cleanup refused an unrecorded or substituted link or junction.'
      );
      continue;
    }
    if (st.isDirectory()) walkSafe(file, links, identities);
    else check(st.isFile() && st.nlink === 1, 'WORKSPACE_SPECIAL', 'Cleanup refused a special or hard-linked file.');
  }
}
// Codex's own scratch aliases: tmp/arg0, from 0.163.0 tmp/arg0-<platform> (arg0-macos).
export function recordPreparedLinks(cell, { codexScratchOnly = false } = {}) {
  const known = new Set(Object.values(cell.journal.links ?? {}));
  cell.journal.links ??= {};
  cell.journal.linkIdentities ??= {};
  noLinks(cell.root);
  function visit(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name),
        st = fs.lstatSync(p);
      if (st.isSymbolicLink()) {
        const target = fs.readlinkSync(p),
          relative = path.relative(cell.root, p).split(path.sep).join('/');
        if (
          !codexScratchOnly ||
          (/^home\/\.codex\/tmp\/arg0(?:-[a-z0-9]+)?\/codex-arg0[^/]+\/(?:applypatch|apply_patch|codex-execve-wrapper)$/.test(relative) &&
            known.has(target))
        ) {
          const identity = linkIdentity(p);
          if (Object.hasOwn(cell.journal.links, p))
            check(
              cell.journal.links[p] === target && cell.journal.linkIdentities[p] && hash(cell.journal.linkIdentities[p]) === hash(identity),
              'WORKSPACE_LINK',
              'Refusing to re-journal a changed or unidentified link.'
            );
          cell.journal.links[p] = target;
          cell.journal.linkIdentities[p] = identity;
        }
      } else if (st.isDirectory()) visit(p);
    }
  }
  visit(cell.root);
  cell.save();
}
// uv (run by agent tool commands) keeps each unpacked wheel in its cell cache
// as a relative link wheels-vN/<index>/<package>/<version> -> ../../../archive-vN/<id>. Such a link is owned by the cell when its
// target is a real directory inside that same cache. Cleanup journals these (identity included) after owned processes stop;
// any other link, a target outside the cache, or a target that is itself a link still refuses cleanup.
// A uv tool environment (uv run --with / uvx by an agent command) adds environments-vN/<h>/<h> -> ../../archive-vN/<id> (same
// rule: a real directory inside the cache) and a venv under archive-vN/<id>/bin whose python* links name a sibling python*
// or an absolute interpreter that is a regular file (uv's managed Python). Cleanup only unlinks such a link, never its target.
const UV_CACHE_LINK = /^cache\/uv\/wheels-v\d+\/[^/]+\/[^/]+\/[^/]+$/,
  UV_CACHE_TARGET = /^\.\.\/\.\.\/\.\.\/archive-v\d+\/[A-Za-z0-9_-]+$/;
const UV_ENV_LINK = /^cache\/uv\/environments-v\d+\/[^/]+\/[^/]+$/,
  UV_ENV_TARGET = /^\.\.\/\.\.\/archive-v\d+\/[A-Za-z0-9_-]+$/;
const UV_VENV_PYTHON = /^cache\/uv\/archive-v\d+\/[A-Za-z0-9_-]+\/bin\/python(?:3(?:\.\d+)?)?$/,
  UV_VENV_SIBLING = /^python(?:3(?:\.\d+)?)?$/;
export function recordCacheLinks(journal) {
  const base = path.join(journal.root, 'cache', 'uv');
  if (!fs.existsSync(base)) return [];
  noLinks(base);
  journal.links ??= {};
  journal.linkIdentities ??= {};
  const recorded = [];
  (function visit(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name),
        st = fs.lstatSync(p);
      if (st.isDirectory()) {
        visit(p);
        continue;
      }
      if (!st.isSymbolicLink() || Object.hasOwn(journal.links, p)) continue;
      const target = fs.readlinkSync(p),
        relative = path.relative(journal.root, p).split(path.sep).join('/');
      const resolved = path.resolve(path.dirname(p), target),
        inside = path.relative(base, resolved);
      if (UV_VENV_PYTHON.test(relative)) {
        if (UV_VENV_SIBLING.test(target)) {
          if (path.dirname(resolved) !== path.dirname(p)) continue;
        } else {
          if (!path.isAbsolute(target) || !fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) continue;
        }
      } else {
        if (!((UV_CACHE_LINK.test(relative) && UV_CACHE_TARGET.test(target)) || (UV_ENV_LINK.test(relative) && UV_ENV_TARGET.test(target))))
          continue;
        if (!inside || inside.startsWith('..') || path.isAbsolute(inside) || !fs.existsSync(resolved)) continue;
        const t = fs.lstatSync(resolved);
        if (!t.isDirectory() || t.isSymbolicLink()) continue;
      }
      journal.links[p] = target;
      journal.linkIdentities[p] = linkIdentity(p);
      recorded.push(relative);
    }
  })(base);
  return recorded;
}
// A Python virtual environment an agent made inside the cell (python -m venv; live OpenCode cost round c1: tmp/opencode/venv)
// keeps its interpreter as links in <venv>/bin: python, python3, python3.N and, from Python 3.14, '𝜋thon', each naming a sibling
// python* or an absolute interpreter that is a regular file. Inside a real directory with a pyvenv.cfg file, such a link is owned
// by the cell; cleanup only unlinks it, never its target. Any other link still refuses cleanup.
const VENV_LINK = /^(?:python(?:3(?:\.\d+)?)?|\u{1D70B}thon)$/u,
  VENV_SIBLING = /^python(?:3(?:\.\d+)?)?$/;
export function recordVenvLinks(journal) {
  noLinks(journal.root);
  journal.links ??= {};
  journal.linkIdentities ??= {};
  const recorded = [];
  (function visit(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name),
        st = fs.lstatSync(p);
      if (st.isDirectory()) {
        visit(p);
        continue;
      }
      if (!st.isSymbolicLink() || Object.hasOwn(journal.links, p) || !VENV_LINK.test(ent.name) || path.basename(dir) !== 'bin') continue;
      const venv = path.dirname(dir),
        cfg = path.join(venv, 'pyvenv.cfg');
      if (!fs.existsSync(cfg) || !fs.lstatSync(cfg).isFile() || fs.lstatSync(venv).isSymbolicLink()) continue;
      const target = fs.readlinkSync(p),
        resolved = path.resolve(dir, target);
      if (VENV_SIBLING.test(target)) {
        if (path.dirname(resolved) !== dir) continue;
      } else if (!path.isAbsolute(target) || !fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) continue;
      journal.links[p] = target;
      journal.linkIdentities[p] = linkIdentity(p);
      recorded.push(path.relative(journal.root, p).split(path.sep).join('/'));
    }
  })(journal.root);
  return recorded;
}
export function createWorkspace(stateDirectory, id) {
  check(/^[a-z0-9-]{1,100}$/.test(id), 'RUN_ID', 'Invalid run identifier.', 64);
  const runs = directory(path.join(stateDirectory, 'runs'));
  const recordPath = path.join(runs, id + '.json');
  check(!fs.existsSync(recordPath), 'RUN_EXISTS', 'Run identifier has already been consumed.');
  // realpath resolves platform temp aliases before applying the no-link rule.
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'hurry-up-' + id + '-'));
  fs.chmodSync(root, 0o700);
  const nonce = token();
  fs.writeFileSync(path.join(root, '.owner'), nonce, { flag: 'wx', mode: 0o600 });
  const journal = {
    version: 1,
    id,
    root,
    identity: fileIdentity(root),
    nonce,
    phase: 'prepared',
    owner: { pid: process.pid, identity: processIdentity(process.pid) },
    processes: [],
    listeners: [],
    createdAt: new Date().toISOString(),
    cleanup: null
  };
  writeJSON(recordPath, journal, true);
  return {
    root,
    env: environment(root),
    journal,
    recordPath,
    save() {
      writeJSON(recordPath, journal);
    },
    process(record) {
      journal.processes.push(record);
      this.save();
    },
    listener(port) {
      journal.listeners.push({ host: '127.0.0.1', port });
      this.save();
    }
  };
}
async function listening({ host, port }) {
  return new Promise(resolve => {
    const s = net.connect({ host, port });
    s.setTimeout(300);
    s.once('connect', () => {
      s.destroy();
      resolve(true);
    });
    s.once('error', () => resolve(false));
    s.once('timeout', () => {
      s.destroy();
      resolve(false);
    });
  });
}
export async function cleanupWorkspace(recordPath, { retain = false, forceCurrent = false } = {}) {
  const j = readJSON(recordPath);
  check(j.version === 1 && path.basename(recordPath) === j.id + '.json', 'JOURNAL', 'Invalid ownership journal.');
  if (j.cleanup?.removed && !fs.existsSync(j.root)) return j.cleanup;
  check(forceCurrent || !alive(j.owner), 'RUN_ACTIVE', 'Run supervisor is still alive; refusing recovery.');
  if (!fs.existsSync(j.root)) {
    check(j.phase === 'removing', 'ROOT_MISSING', 'Workspace disappeared before a removal record.');
    j.cleanup = { removed: true, processesStopped: true, listenersClosed: true };
    writeJSON(recordPath, j);
    return j.cleanup;
  }
  noLinks(j.root);
  check(hash(fileIdentity(j.root)) === hash(j.identity), 'ROOT_REPLACED', 'Workspace identity changed.');
  noLinks(path.join(j.root, '.owner'));
  check(fs.readFileSync(path.join(j.root, '.owner'), 'utf8') === j.nonce, 'OWNER_CHANGED', 'Workspace ownership marker changed.');
  for (const record of j.processes.slice().reverse()) await terminate(record);
  for (const item of j.listeners)
    check(!(await listening(item)), 'LISTENER_ALIVE', 'An owned listener remains open; cleanup is incomplete.', 1);
  const cacheLinks = recordCacheLinks(j),
    venvLinks = recordVenvLinks(j);
  if (cacheLinks.length || venvLinks.length) writeJSON(recordPath, j);
  walkSafe(j.root, j.links ?? {}, j.linkIdentities ?? {});
  j.phase = retain ? 'retained' : 'removing';
  writeJSON(recordPath, j);
  if (!retain) fs.rmSync(j.root, { recursive: true });
  j.cleanup = {
    removed: !fs.existsSync(j.root),
    retained: retain,
    ...(cacheLinks.length ? { ownedCacheLinks: cacheLinks.length } : {}),
    ...(venvLinks.length ? { ownedVenvLinks: venvLinks.length } : {}),
    processesStopped: j.processes.every(
      p => !alive(p) && (!p.jobName || p.jobVerified === true) && !p.descendantInspectionFailed && (p.members ?? []).every(m => !alive(m))
    ),
    listenersClosed: true
  };
  j.phase = retain ? 'retained' : 'complete';
  writeJSON(recordPath, j);
  return j.cleanup;
}
export function abandoned(stateDirectory) {
  const dir = path.join(stateDirectory, 'runs');
  if (!fs.existsSync(dir)) return [];
  noLinks(dir);
  return fs
    .readdirSync(dir)
    .filter(f => f.endsWith('.json'))
    .map(f => readJSON(path.join(dir, f)))
    .filter(j => !j.cleanup?.removed && !alive(j.owner))
    .map(j => ({ id: j.id, phase: j.phase, recoveryRequired: true }));
}
