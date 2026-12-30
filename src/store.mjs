import {
  lstatSync,
  readlinkSync,
  fstatSync,
  mkdirSync,
  openSync,
  closeSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  fsyncSync,
  renameSync,
  unlinkSync,
  rmdirSync,
  rmSync,
  existsSync,
  constants
} from 'node:fs';
import { dirname, join, resolve, parse, sep, isAbsolute } from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { homedir, uptime } from 'node:os';
import { execFileSync } from 'node:child_process';
import { check, hash, canonical, restarted } from './value.mjs';

// A command hook runs under its host's time limit (10 s for Claude Code, Codex and Grok Build in installer/recipes.mjs).
// Claude Code drops a timed-out hook's answer and lets the tool call through its own permission flow.
// entry.mjs sets a deadline well inside that (HOOK_BUDGET_MS from the process start) and answers with a
// refusal itself when work is still pending then; every wait that could pass it (PowerShell, a busy lock, the boot clock, the
// pricing download) is cut to the time left before it, less a reserve for answering. Processes inside a host set none.
export const HOOK_BUDGET_MS = 7000,
  DEADLINE_RESERVE_MS = 500;
export const OUT_OF_TIME = "Hurry Up could not finish its checks within the CLI's hook time limit. Stop additional work and check status.";
// The entry process supplies an absolute watchdog deadline. In-process hooks
// have independent scopes, and nested operations can only shorten a budget.
let deadline = Infinity;
const hookDeadline = new AsyncLocalStorage();
const endTime = () => Math.min(deadline, hookDeadline.getStore() ?? Infinity);
export function withinHook(fn, ms = HOOK_BUDGET_MS) {
  const start = Number.isFinite(deadline) ? 0 : performance.now();
  return hookDeadline.run(Math.min(endTime(), start + ms), fn);
}
export function setDeadline(at = Infinity) {
  deadline = at;
}
export function timeLeft(ms) {
  return Math.min(ms, Math.floor(endTime() - DEADLINE_RESERVE_MS - performance.now()));
}
// Links: a directory link on the way to a path is followed when it belongs to the current user (or the system) and leads to a
// directory of theirs: dotfile managers (GNU stow, chezmoi, home-manager) link ~/.config, ~/.claude or ~/.codex this way. The
// link is resolved one hop at a time, never by the filesystem: every link met on the way (including a link inside another
// link's target, or in the target's own folders) and every folder reached through a link must be the user's (or the system's);
// a link owned by anyone else, a dangling link, and a loop or a chain longer than MAX_LINKS are refused. The path itself (a
// file or directory Hurry Up reads, writes or owns) is never a link and never has other hard links, and on Windows every link
// is refused. The error names the offending path.
// directoryLink: the path is a directory something is written into (a file's parent), so it may itself be such a user-owned
// directory link; everything Hurry Up writes or owns is still checked without it. lstat: tests simulate ownership through it.
export const MAX_LINKS = 40;
export function safePath(path, privateLeaf = false, options = {}) {
  return walkPath(path, privateLeaf, options, false);
}
// T3 links an Antigravity account's MCP config to a shared file. Resolve that one registration before planning edits.
// The caller receives the target path, so all subsequent file operations still go through ordinary safePath checks.
export function sharedFilePath(path) {
  return walkPath(path, false, {}, true);
}
function walkPath(path, privateLeaf, { directoryLink = false, lstat = lstatSync }, sharedFile) {
  const absolute = resolve(path),
    root = parse(absolute).root;
  const uid = process.platform !== 'win32' && typeof process.getuid === 'function' ? process.getuid() : null;
  const mine = s => uid !== null && (s.uid === uid || s.uid === 0);
  const refuse = (ok, at, why = '') => check(ok, 'path', `Hurry Up refuses linked configuration or state paths (${at} is a link${why}).`);
  // What is left to walk: path parts, and for each link being followed, a mark where its target ends ({ close: link }).
  const parts = absolute.slice(root.length).split(sep).filter(Boolean),
    pending = parts.map((part, i) => ({ part, leaf: i === parts.length - 1 }));
  const open = [];
  let real = root,
    hops = 0;
  while (pending.length) {
    const item = pending.shift();
    if (item.close) {
      // A final shared-file link must end at a regular file. All directory links must still end at directories.
      const s = lstat(real);
      if (item.file) refuse(s.isFile() && mine(s) && s.nlink === 1, item.close, ' to an unsafe file');
      else
        refuse(
          s.isDirectory() && mine(s),
          item.close,
          s.isDirectory() ? " to another user's directory" : ' to something other than a directory'
        );
      open.pop();
      continue;
    }
    if (item.part === '.') continue;
    if (item.part === '..') {
      real = dirname(real);
      continue;
    }
    const current = join(real, item.part);
    let s;
    try {
      s = lstat(current);
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      refuse(!open.length, open.at(-1), ' to a missing directory');
      real = current;
      continue; // Not created yet: nothing below it exists either.
    }
    if (s.isSymbolicLink()) {
      const file = sharedFile && item.leaf;
      refuse((!item.leaf || directoryLink || file) && uid !== null, current);
      refuse(mine(s), current, ' owned by another user');
      refuse(++hops <= MAX_LINKS, current, ' in a loop or too long a chain');
      const target = readlinkSync(current);
      if (file) refuse(!target.endsWith(sep), current, ' to a directory');
      if (isAbsolute(target)) real = parse(target).root;
      pending.unshift(
        ...target
          .slice(isAbsolute(target) ? parse(target).root.length : 0)
          .split(sep)
          .filter(Boolean)
          .map((part, i, parts) => ({ part, leaf: file && i === parts.length - 1 })),
        { close: current, file }
      );
      open.push(current);
      continue;
    }
    real = current;
    if (open.length) refuse(mine(s), open.at(-1), `, and ${current} on its way belongs to another user`);
    check(!s.isFile() || s.nlink === 1, 'path', `Hurry Up refuses linked configuration or state paths (${current} has other hard links).`);
    check(s.isFile() || s.isDirectory(), 'path', 'Hurry Up refuses special configuration or state files.');
    if (sharedFile) check(item.leaf ? s.isFile() : s.isDirectory(), 'path', 'Expected a regular configuration file.');
    if (item.leaf && privateLeaf && process.platform !== 'win32')
      check(s.uid === process.getuid() && (s.mode & 0o077) === 0, 'permissions', 'Hurry Up state must be private to the current user.');
  }
  return sharedFile ? real : absolute;
}
// Windows: each directory is owned by the current user, inherits nothing, and allows no one else. Every directory Hurry Up
// creates gets that ACL, including parents created on the way (a new directory otherwise inherits its parent's rules, is not
// "protected", and would fail the check later). Checked in Windows PowerShell with .NET types only (no cmdlet: New-Object and
// friends autoload modules, which can take longer than the timeout on a fresh profile), with the environment PowerShell needs
// to start, one PowerShell for all directories of one call, and fail-closed on any doubt. A directory verified in this process
// (same identity) is trusted for WINDOWS_ACL_TTL_MS, so a hook (which answers within HOOK_BUDGET_MS) starts PowerShell once,
// not for every transaction. Its rules can change without its identity changing, so a process that lives on inside the host
// (Pi, OpenCode) checks it again after that: 30 s bounds how long a folder opened to others stays trusted, and a check
// that is due also re-checks every other directory past half its time, so a long session starts about one PowerShell per 15-30 s
// while it writes (each start blocks the host for a large part of a second), not one per directory.
const WINDOWS_ENV = [
  'SystemRoot',
  'windir',
  'ComSpec',
  'PATH',
  'PATHEXT',
  'PSModulePath',
  'LOCALAPPDATA',
  'APPDATA',
  'ProgramData',
  'USERNAME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'TEMP',
  'TMP'
];
export const WINDOWS_ACL_TTL_MS = 30000;
const verifiedWindows = new Map(); // identity -> { path, at }
// paths: directories to check, in order; created: the subset Hurry Up just created (they get the private ACL first).
export function windowsAclEnvironment(env = process.env, paths = [], created = []) {
  const out = {};
  for (const name of WINDOWS_ENV) {
    const key = Object.keys(env).find(k => k.toUpperCase() === name.toUpperCase());
    if (key && typeof env[key] === 'string') out[name] = env[key];
  }
  out.SystemRoot ??= 'C:\\Windows';
  out.USERPROFILE ??= homedir();
  out.TEMP ??= out.TMP ?? homedir();
  out.TMP ??= out.TEMP;
  const list = [].concat(paths).filter(Boolean),
    made = new Set([].concat(created));
  return { ...out, HURRYUP_ACL_PATHS: list.join('|'), HURRYUP_ACL_CREATE: list.map(p => (made.has(p) ? '1' : '0')).join('|') };
}
export const WINDOWS_ACL_SCRIPT = `$ErrorActionPreference='Stop'; $sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User
$paths=$env:HURRYUP_ACL_PATHS.Split('|'); $create=$env:HURRYUP_ACL_CREATE.Split('|')
for ($i=0; $i -lt $paths.Length; $i++) {
 $p=$paths[$i]
 if ($create[$i] -eq '1') {
  $acl=[System.Security.AccessControl.DirectorySecurity]::new()
  $acl.SetOwner($sid); $acl.SetAccessRuleProtection($true,$false)
  $inherit=[System.Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit'
  $rule=[System.Security.AccessControl.FileSystemAccessRule]::new($sid,[System.Security.AccessControl.FileSystemRights]::FullControl,$inherit,[System.Security.AccessControl.PropagationFlags]::None,[System.Security.AccessControl.AccessControlType]::Allow)
  $acl.AddAccessRule($rule); ([System.IO.DirectoryInfo]::new($p)).SetAccessControl($acl)
 }
 $acl=([System.IO.DirectoryInfo]::new($p)).GetAccessControl()
 if ($acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value -ne $sid.Value -or -not $acl.AreAccessRulesProtected) {throw 'owner'}
 foreach ($r in $acl.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier])) {if($r.AccessControlType -eq 'Allow' -and $r.IdentityReference.Value -ne $sid.Value){throw 'access'}}
}
'private'`;
const windowsKey = path => {
  const s = lstatSync(path);
  return `${path}|${s.dev}|${s.ino}|${s.birthtimeMs}`;
};
function runWindowsAcl(pending, created) {
  const executable = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    timeout = timeLeft(30000);
  if (timeout <= 0) return 'the permission check timed out';
  try {
    const result = execFileSync(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', WINDOWS_ACL_SCRIPT], {
      encoding: 'utf8',
      timeout,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: windowsAclEnvironment(process.env, pending, created)
    });
    return result.trim() === 'private' ? null : 'unexpected answer';
  } catch (e) {
    return windowsAclFailure(e);
  }
}
const plainDirectory = path => {
  try {
    const s = lstatSync(path);
    return s.isDirectory() && !s.isSymbolicLink();
  } catch {
    return false;
  }
};
const remember = (paths, now) => {
  for (const path of paths) verifiedWindows.set(windowsKey(path), { path, at: now });
};
const forget = paths => {
  for (const path of paths)
    try {
      verifiedWindows.delete(windowsKey(path));
    } catch {
      /* Gone. */
    }
};
// The directories of this call that need a check (new, or verified longer ago than the TTL), with every other remembered
// directory past half its time when any check is due (one PowerShell refreshes them all).
function due(paths, created, now) {
  const pending = paths.filter(path => {
    const v = created.includes(path) ? null : verifiedWindows.get(windowsKey(path));
    return !v || !(now - v.at >= 0 && now - v.at < WINDOWS_ACL_TTL_MS);
  });
  if (!pending.length) return pending;
  for (const [key, { path, at }] of verifiedWindows) {
    if ((now - at >= 0 && now - at < WINDOWS_ACL_TTL_MS / 2) || pending.includes(path)) continue;
    if (plainDirectory(path) && windowsKey(path) === key) pending.push(path);
    else verifiedWindows.delete(key);
  }
  return pending;
}
// Fail-closed, with a reason that is safe to show (a fixed phrase, never PowerShell's own output). run and now: tests.
export function windowsACL(paths, created = [], { run = runWindowsAcl, now = performance.now() } = {}) {
  const pending = due(paths, created, now);
  if (!pending.length) return;
  const reason = run(pending, created);
  if (reason !== null) forget(pending);
  check(reason === null, 'permissions', `Hurry Up cannot verify private Windows state permissions (${reason}). Stop and check status.`);
  remember(pending, now);
}
// Windows: check the existing directories a process is about to use in one PowerShell, instead of one per directory (each start
// costs a large part of a second, and a hook uses several). Best effort: nothing is remembered unless all of them pass, and
// every directory is still checked, fail-closed, when it is used. Elsewhere this does nothing.
// A read-only probe requires every directory to exist and pass, without creating or repairing any of them.
export function verifyPrivateDirectories(
  paths,
  platform = process.platform,
  { run = runWindowsAcl, now = performance.now(), required = false } = {}
) {
  if (required) {
    for (const path of paths) {
      const checked = safePath(path, true);
      check(plainDirectory(checked), 'path', 'Missing private Hurry Up directory.');
      const stat = lstatSync(checked);
      if (platform !== 'win32')
        check(
          stat.uid === process.getuid() && (stat.mode & 0o077) === 0,
          'permissions',
          'Hurry Up state must be private to the current user.'
        );
    }
    if (platform === 'win32') windowsACL(paths, [], { run, now });
    return true;
  }
  if (platform !== 'win32') return false;
  const pending = due([...new Set(paths)].filter(plainDirectory), [], now);
  if (!pending.length) return false;
  if (run(pending, []) !== null) {
    forget(pending);
    return false;
  }
  remember(pending, now);
  return true;
}
export function windowsAclFailure(e) {
  if (e?.code === 'ETIMEDOUT' || e?.signal) return 'the permission check timed out';
  if (typeof e?.status !== 'number') return 'PowerShell could not start';
  const said = String(e.stderr ?? '');
  return /\bowner\b/.test(said)
    ? 'a directory is not owned by you or still inherits other rules'
    : /\baccess\b/.test(said)
      ? 'a directory allows other users'
      : `the permission check failed (exit ${e.status})`;
}
// Windows: the missing directories of a path are made under a fresh staging name next to the outermost one, secured (owner-only,
// inheriting nothing), and only then renamed into place, so a directory never appears under its real name before it is private.
// Several hook processes create the same state directory at once; without this, one could see another's directory between its
// creation and its ACL and fail closed. When another process wins the rename, its (already private) directory is used.
// Windows: create and secure multiple missing private directories in one ACL call whenever possible.
// Missing chains are grouped by outermost missing ancestor; each group is staged under a sibling
// .hurryup-<uuid>.tmp folder, all staged directories are secured together, and each root is renamed
// into place. A group that loses a concurrent creation race retries only what is still missing.
export function createPrivateMany(targets, { secure, rename = renameSync, attempts = 8 } = {}) {
  const unique = [...new Set(targets.map(target => resolve(target)))];
  const created = [];
  for (let attempt = 0; attempt < attempts; attempt++) {
    const groups = new Map();
    for (const target of unique) {
      const missing = [];
      let at = target;
      while (!existsSync(at)) {
        missing.unshift(at);
        const up = dirname(at);
        if (up === at) break;
        at = up;
      }
      if (!missing.length) continue;
      const top = missing[0];
      let set = groups.get(top);
      if (!set) {
        set = new Set();
        groups.set(top, set);
      }
      for (const p of missing) set.add(p);
    }
    if (!groups.size) return created;
    const stagedGroups = [];
    const allStaged = [];
    for (const [top, paths] of groups) {
      const ordered = [...paths].sort((a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0));
      const staging = join(dirname(top), `.hurryup-${randomUUID()}.tmp`);
      const staged = ordered.map(p => staging + p.slice(top.length));
      stagedGroups.push({ top, ordered, staging, staged, moved: false });
      allStaged.push(...staged);
    }
    try {
      for (const g of stagedGroups) for (const p of g.staged) mkdirSync(p, { recursive: true, mode: 0o700 });
      secure(allStaged);
      for (const g of stagedGroups) {
        for (let wait = 0; !g.moved; wait++) {
          try {
            rename(g.staging, g.top);
            g.moved = true;
            created.push(...g.ordered);
          } catch (e) {
            if (existsSync(g.top)) break; // Another process made it first.
            // Antivirus or the indexer can hold a new directory open for a moment.
            if (!['EPERM', 'EACCES', 'EBUSY'].includes(e.code) || wait >= 20) throw e;
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
          }
        }
      }
    } finally {
      for (const g of stagedGroups) {
        if (g.moved) continue;
        try {
          rmSync(g.staging, { recursive: true, force: true, maxRetries: 3 });
        } catch {
          /* Best-effort cleanup; never mask the original error or skip remaining staging dirs. */
        }
      }
    }
    if (stagedGroups.every(g => g.moved)) return created;
  }
  check(false, 'permissions', 'Hurry Up could not create its private Windows state directory. Stop and check status.');
}
export function createPrivate(target, options = {}) {
  return createPrivateMany([target], options);
}
export function privateDirectories(paths, { platform = process.platform, run = runWindowsAcl, now, create = createPrivateMany } = {}) {
  const list = [...new Set(paths.map(path => (safePath(path), resolve(path))))];
  if (!list.length) return [];
  if (platform === 'win32') {
    const acl = () => ({ run, now: now ?? performance.now() });
    const existing = list.filter(existsSync);
    if (existing.length) windowsACL(existing, [], acl());
    const made = create(list, { secure: staged => windowsACL(staged, staged, acl()) });
    // Verified under the staging names; the renames kept each directory's identity and ACL.
    if (made.length) remember(made, now ?? performance.now());
    for (const target of list) safePath(target, true);
    windowsACL(list, [], acl());
    return list;
  }
  for (const target of list) {
    mkdirSync(target, { recursive: true, mode: 0o700 });
    safePath(target, true);
  }
  return list;
}
export function privateDirectory(path) {
  privateDirectories([path]);
  return path;
}
export function home(env = process.env, userHome = homedir(), platform = process.platform) {
  if (env.HURRYUP_HOME) return resolve(env.HURRYUP_HOME);
  if (platform === 'win32') return join(env.LOCALAPPDATA || join(userHome, 'AppData', 'Local'), 'HurryUp');
  if (platform === 'darwin') return join(userHome, 'Library', 'Application Support', 'HurryUp');
  return join(env.XDG_STATE_HOME || join(userHome, '.local', 'state'), 'hurry-up');
}
// The product's own installed files (code, contracts, the skill), read to hash or stage them. Package managers install these as
// hard links into their store (pnpm on Linux), so other hard links are expected here; a symbolic link or a special file is
// still refused. Never for state or configuration (use read()).
export function readPackageFile(path, maxBytes = 16 * 1024 * 1024) {
  const s = lstatSync(path);
  check(!s.isSymbolicLink() && s.isFile() && s.size <= maxBytes, 'path', `Hurry Up refuses a linked or special package file (${path}).`);
  return readFileSync(path, 'utf8');
}
export function read(path, maxBytes = 64 * 1024 * 1024) {
  safePath(path);
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
    const s = fstatSync(fd);
    check(s.isFile() && s.nlink === 1 && s.size <= maxBytes, 'file', 'A Hurry Up file is unsafe or exceeds the supported size.');
    const current = lstatSync(path);
    check(
      current.dev === s.dev && current.ino === s.ino && !current.isSymbolicLink(),
      'file-changed',
      'A Hurry Up file changed while it was being opened.'
    );
    const raw = readFileSync(fd);
    check(raw.length <= maxBytes, 'file-size', 'A Hurry Up file exceeded the supported size while reading.');
    return raw.toString('utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
export function write(path, content, before = read(path)) {
  safePath(path);
  safePath(dirname(path), false, { directoryLink: true });
  check(
    typeof content === 'string' && Buffer.byteLength(content) <= 64 * 1024 * 1024,
    'file-size',
    'Hurry Up state exceeded its safe size.'
  );
  const temp = `${path}.${randomUUID()}.tmp`;
  let fd;
  try {
    fd = openSync(temp, 'wx', before === null ? 0o600 : lstatSync(path).mode & 0o777);
    writeFileSync(fd, content);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    check(read(path) === before, 'conflict', 'The file changed during this operation. Hurry Up did not replace it.');
    renameSync(temp, path);
    if (process.platform !== 'win32') {
      const parent = openSync(dirname(path), 'r');
      try {
        fsyncSync(parent);
      } finally {
        closeSync(parent);
      }
    }
  } finally {
    if (fd !== undefined) closeSync(fd);
    try {
      unlinkSync(temp);
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
  }
}
// A named writer lives alongside the admission lock. Keep the directory's private ACL
// and owner/boot checks without creating a permanent directory per receipt.
function writerPath(directory, digest) {
  if (!digest) return join(directory, '.lock');
  check(/^[a-f0-9]{64}$/.test(digest), 'identity', 'Invalid Hurry Up writer identity.');
  return join(directory, '.lock-' + digest);
}
const NONCE_RE = /^[A-Za-z0-9-]{1,64}$/;
const CLAIM_MARKER_RE = /^(reclaimed|released)-(?:(\d+)-)?[A-Za-z0-9-]+$/;
function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code !== 'ESRCH';
  }
}
function readLegacyClaimPid(path) {
  try {
    const raw = read(path);
    const pid = Number(raw?.split(':')[0]);
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}
function removeLockDir(path) {
  try {
    for (const name of readdirSync(path)) {
      try {
        unlinkSync(join(path, name));
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
    }
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  try {
    rmdirSync(path);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
}
// Retiring a lock renames the directory out of the active lock path before removing owner.json,
// so the active lock path is never observed as an empty directory during release or recovery.
function retireLock(directory, lock) {
  const retiring = join(directory, `.lock-retire-${randomUUID()}.tmp`);
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(lock, retiring);
      break;
    } catch (e) {
      if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code) || attempt >= 20) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  removeLockDir(retiring);
}
function stageLock(directory, ownerBytes, nonce) {
  const stage = join(directory, `.lock-stage-${randomUUID()}.tmp`);
  mkdirSync(stage, { mode: 0o700 });
  try {
    writeFileSync(join(stage, 'owner.json'), ownerBytes, { flag: 'wx', mode: 0o600 });
    writeFileSync(join(stage, `nonce-${nonce}`), '', { flag: 'wx', mode: 0o600 });
    return stage;
  } catch (e) {
    removeLockDir(stage);
    throw e;
  }
}
function releaseLock(directory, lock, nonce) {
  const owner = join(lock, 'owner.json');
  let parsed = null;
  try {
    const raw = read(owner);
    parsed = raw === null ? null : JSON.parse(raw);
  } catch {
    parsed = null;
  }
  check(parsed?.nonce === nonce, 'lock-changed', 'The Hurry Up lock changed ownership before it was released.');
  const sentinel = join(lock, `nonce-${nonce}`);
  safePath(sentinel);
  try {
    renameSync(sentinel, join(lock, `released-${process.pid}-${nonce}`));
  } catch (e) {
    if (e.code === 'ENOENT') check(false, 'lock-changed', 'The Hurry Up lock changed ownership before it was released.');
    throw e;
  }
  retireLock(directory, lock);
}
function acquireLock(directory, lock, ownerBytes, nonce, timeoutMs) {
  const wait = timeLeft(timeoutMs),
    end = performance.now() + wait;
  const failBusy = () => {
    check(wait === timeoutMs, 'deadline', OUT_OF_TIME);
    check(false, 'locked', 'Hurry Up state is busy or has an interrupted writer. Stop additional work and check status.');
  };
  if (existsSync(lock) && wait <= 0) failBusy();
  const stage = stageLock(directory, ownerBytes, nonce);
  let acquired = false;
  try {
    for (;;) {
      let busy = false;
      // On POSIX, rename() replaces an empty target directory; never clobber an existing lock directory.
      if (existsSync(lock)) busy = true;
      else
        try {
          renameSync(stage, lock);
          acquired = true;
          break;
        } catch (e) {
          const contention =
            e.code === 'EEXIST' ||
            e.code === 'ENOTEMPTY' ||
            (process.platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes(e.code));
          if (!contention) throw e;
          busy = true;
        }
      if (busy) {
        if (performance.now() >= end) failBusy();
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
  } finally {
    if (!acquired) removeLockDir(stage);
  }
}
export function locked(directory, action, timeoutMs = 2000, digest, { create = true } = {}) {
  if (create) privateDirectory(directory);
  else verifyPrivateDirectories([directory], process.platform, { required: true });
  const lock = writerPath(directory, digest);
  // The owner record is ready before the lock exists: a clock that throws (no time left, sysctl failing) or a SIGKILL
  // mid-write must not leave a lock with no owner, which recovery rightly refuses to remove.
  const { boot, mono } = clock();
  const nonce = randomUUID();
  const ownerBytes = canonical({ pid: process.pid, boot, mono, nonce, createdAt: new Date().toISOString() });
  acquireLock(directory, lock, ownerBytes, nonce, timeoutMs);
  try {
    return action();
  } finally {
    releaseLock(directory, lock, nonce);
  }
}
// A writer lock's owner: 'free' (no lock), 'busy' (its owner may be running), 'stale' (its owner provably exited: no process
// has its pid, or the machine provably restarted since it was taken, see restarted()) or 'unverifiable' (no readable owner
// record). A changed macOS or Windows boot identity alone is a clock correction as likely as a restart: the pid decides.
function lockStateAt(lock, current = null) {
  const path = join(lock, 'owner.json');
  if (!existsSync(lock)) return { state: 'free' };
  let raw = null,
    owner = null;
  try {
    raw = read(path);
    owner = raw === null ? null : JSON.parse(raw);
  } catch {
    owner = null;
  }
  if (raw === null && !existsSync(lock)) return { state: 'free' };
  if (!owner || !Number.isSafeInteger(owner.pid) || owner.pid <= 0) return { state: 'unverifiable', raw };
  if (owner.nonce !== undefined && (typeof owner.nonce !== 'string' || !NONCE_RE.test(owner.nonce))) return { state: 'unverifiable', raw };
  const nonce = owner.nonce ?? null;
  let now = current;
  if (now === null)
    try {
      now = clock();
    } catch {
      /* Unknown boot: only a missing pid proves exit. */
    }
  if (now && restarted(owner, now)) return { state: 'stale', pid: owner.pid, createdAt: owner.createdAt ?? null, raw, nonce };
  const dead = !pidAlive(owner.pid);
  return { state: dead ? 'stale' : 'busy', pid: owner.pid, createdAt: owner.createdAt ?? null, raw, nonce };
}
export function lockState(directory, current = null, digest) {
  return lockStateAt(writerPath(directory, digest), current);
}
// Atomically claim ownership of a verified stale lock directory before retiring it.
// Nonced locks serialize on kernel-atomic rename of nonce-<nonce> -> reclaimed-<pid>-<uuid>,
// so concurrent recoveries or a live replacement with a new nonce can never be clobbered.
function claimStaleLock(lock, found) {
  const ownerPath = join(lock, 'owner.json');
  const claimPath = join(lock, `reclaimed-${process.pid}-${randomUUID()}`);
  const legacyMarker = join(lock, 'reclaimed-legacy');
  const winRetry = e => process.platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes(e.code);

  if (found.nonce) {
    const sentinel = join(lock, `nonce-${found.nonce}`);
    safePath(sentinel);
    try {
      renameSync(sentinel, claimPath);
      return true;
    } catch (e) {
      if (e.code !== 'ENOENT' && !winRetry(e)) throw e;
    }
  }

  const end = performance.now() + Math.max(0, timeLeft(2000));
  for (;;) {
    if (!existsSync(lock)) return false;
    safePath(lock);
    let raw;
    try {
      raw = read(ownerPath);
    } catch (e) {
      if (e.code === 'ENOENT') raw = null;
      else if (winRetry(e) && performance.now() < end) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        continue;
      } else throw e;
    }
    if (raw === null && !existsSync(lock)) return false;
    check(raw === found.raw, 'lock-changed', 'The lock changed during recovery.');

    let entries;
    try {
      entries = readdirSync(lock);
    } catch (e) {
      if (e.code === 'ENOENT') return false;
      if (winRetry(e) && performance.now() < end) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        continue;
      }
      throw e;
    }

    const nonceFile = entries.find(name => name.startsWith('nonce-'));
    if (nonceFile) {
      check(found.nonce && nonceFile === `nonce-${found.nonce}`, 'lock-changed', 'The lock changed during recovery.');
      const sentinel = join(lock, nonceFile);
      safePath(sentinel);
      try {
        renameSync(sentinel, claimPath);
        return true;
      } catch (e) {
        if (e.code === 'ENOENT') continue;
        if (winRetry(e) && performance.now() < end) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
          continue;
        }
        throw e;
      }
    }

    const legacy = entries.includes('reclaimed-legacy');
    const marker = entries.find(name => name !== 'reclaimed-legacy' && CLAIM_MARKER_RE.test(name));
    if (marker || legacy) {
      let claimantPid = null;
      let isReleased = false;
      if (marker) {
        const match = CLAIM_MARKER_RE.exec(marker);
        isReleased = match[1] === 'released';
        claimantPid = match[2] ? Number(match[2]) : null;
      } else {
        claimantPid = readLegacyClaimPid(legacyMarker);
      }
      // A live recovery process holding this claim is about to retire .lock; wait for it to finish
      // instead of racing. A released-* marker belongs to the lock's own owner (already proved stale).
      if (!isReleased && claimantPid !== null && claimantPid !== process.pid && pidAlive(claimantPid)) {
        check(performance.now() < end, 'locked', 'Another recovery is in progress for this lock.');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        continue;
      }
      const source = join(lock, marker ?? 'reclaimed-legacy');
      safePath(source);
      try {
        renameSync(source, claimPath);
        return true;
      } catch (e) {
        if (e.code === 'ENOENT') continue;
        if (winRetry(e) && performance.now() < end) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
          continue;
        }
        throw e;
      }
    }

    // Legacy lock directory (owner.json only, no nonce-* sentinel): claim exclusively, then re-verify
    // that no live nonced lock replaced .lock in the meantime before retiring.
    const stamp = `${process.pid}:${randomUUID()}`;
    safePath(legacyMarker);
    try {
      writeFileSync(legacyMarker, stamp, { flag: 'wx', mode: 0o600 });
    } catch (e) {
      if (e.code === 'EEXIST' || e.code === 'ENOENT') continue;
      if (winRetry(e) && performance.now() < end) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        continue;
      }
      throw e;
    }
    let afterRaw = null,
      afterEntries = [];
    try {
      afterRaw = read(ownerPath);
      afterEntries = readdirSync(lock);
    } catch (e) {
      if (e.code === 'ENOENT') return false;
      throw e;
    }
    if (afterRaw !== found.raw || afterEntries.some(name => name.startsWith('nonce-'))) {
      try {
        if (read(legacyMarker) === stamp) unlinkSync(legacyMarker);
      } catch {
        /* Best-effort cleanup if the directory already changed or vanished. */
      }
      check(false, 'lock-changed', 'The lock changed during recovery.');
    }
    return true;
  }
}
export function recoverLock(directory, current = null, digest) {
  safePath(directory);
  const lock = writerPath(directory, digest);
  safePath(lock);
  if (!existsSync(lock)) return false;
  const found = lockStateAt(lock, current);
  if (found.state === 'free') return false;
  check(found.state !== 'unverifiable', 'lock-owner', 'The interrupted lock has no verifiable owner. It has not been removed.');
  check(found.state === 'stale', 'locked', 'The lock owner is alive or cannot be verified. Recovery will not affect that process.');
  if (!claimStaleLock(lock, found)) return false;
  retireLock(directory, lock);
  return true;
}
function parseEnvelope(raw) {
  if (raw === null) return null;
  const e = JSON.parse(raw);
  check(e.checksum === hash(e.value), 'integrity', 'Hurry Up state failed its integrity check. Stop additional work.');
  return e.value;
}
export class Store {
  constructor(directory = home()) {
    this.directory = directory;
  }
  path(key) {
    return join(this.directory, `${hash(key)}.json`);
  }
  read(key) {
    return parseEnvelope(read(this.path(key)));
  }
  transaction(key, change) {
    return this.withLock(key, () => {
      const path = this.path(key),
        before = read(path),
        previous = parseEnvelope(before),
        { value, result } = change(previous);
      const next = canonical({ checksum: hash(value), value });
      if (before !== null && next === before) return result;
      write(path, next, before);
      return result;
    });
  }
  withLock(key, commit, options) {
    const lock = (action, digest) => locked(this.directory, action, 2000, digest, options);
    if (!(key?.host && key.turn && key.agent)) return lock(commit);
    // The named lock announces this writer to uninstall and replacement.
    // If the installer already has its barrier, wait for its marker before
    // reading the receipt. Otherwise its check will see our named lock.
    return lock(() => {
      if (existsSync(writerPath(this.directory))) lock(() => {});
      return commit();
    }, hash(key));
  }
}
// Windows: the boot instant as .NET UTC ticks, the form LastBootUpTime gave (now minus the tick count since boot; Windows
// derives LastBootUpTime the same way, so sameBoot allows for small clock steps, and restarted() never takes a larger one for a
// restart). Computed here instead of asking WMI through PowerShell, which took seconds on a cold start inside every hook process,
// and inside the writer lock.
export function windowsBoot(now = Date.now(), uptimeSeconds = uptime()) {
  return String(BigInt(Math.round(now - uptimeSeconds * 1000)) * 10000n + 621355968000000000n);
}
let boot;
export function clock() {
  if (!boot) {
    if (process.platform === 'linux') boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    else if (process.platform === 'darwin') {
      const timeout = timeLeft(3000);
      check(timeout > 0, 'deadline', OUT_OF_TIME);
      boot = execFileSync('/usr/sbin/sysctl', ['-n', 'kern.boottime'], { encoding: 'utf8', timeout }).trim();
    } else if (process.platform === 'win32') boot = windowsBoot();
    else check(false, 'platform', 'This platform has no validated monotonic-clock identity.');
    check(boot.length > 0, 'clock', 'The machine boot identity is unavailable.');
  }
  return { wall: Date.now(), mono: Math.floor(uptime() * 1000), boot };
}
