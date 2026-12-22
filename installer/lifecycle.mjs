import { foreignClaims } from '../integrations/ownership.mjs';
import { createRequire } from 'node:module';
import { bootstrapSource, generation, verifyPayload } from '../integrations/codex-generation.mjs';
import { codexTrust, recordedNode, registeredHooks, validGeneration } from '../integrations/codex-trust.mjs';
import { identity, profilePaths, checkPayload } from '../integrations/registration.mjs';
import {
  readdirSync,
  mkdirSync,
  unlinkSync,
  rmdirSync,
  rmSync,
  existsSync,
  lstatSync,
  statSync,
  realpathSync,
  readFileSync
} from 'node:fs';
import { join, dirname, resolve, sep, basename, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hash, canonical, check, GuardError, restarted } from '../src/value.mjs';
import { REMOVING, limited, invalidateControl } from '../src/runtime.mjs';
import {
  Store,
  home,
  safePath,
  sharedFilePath,
  privateDirectory,
  locked,
  read,
  readPackageFile,
  write,
  clock,
  lockState,
  recoverLock
} from '../src/store.mjs';
import { config, clockSnapshot, formatClock, tick } from '../src/core.mjs';
import { HOSTS, contract, discover, requireCapabilities } from '../integrations/registry.mjs';
import { recipe, locations, pluginEnabled, quote } from './recipes.mjs';
import { matches, change, replace } from './settings.mjs';
import { productBuildHash, productConfigHash } from './identity.mjs';
import { hostProcessRunning, hostProcessIn } from '../integrations/processes.mjs';
import { launcherIdentity } from '../integrations/shell.mjs';
export { hostProcessRunning, hostProcessIn };

const SOURCE = resolve(fileURLToPath(new URL('..', import.meta.url)));
function optionsKey(o) {
  const { dryRun: _dryRun, hostHome: _home, userMcp: _userMcp, ...settings } = o;
  if (settings.scope === 'global') delete settings.project;
  return canonical(settings);
}
function files(directory, prefix = '') {
  return readdirSync(directory, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap(entry => {
      check(!entry.isSymbolicLink(), 'path', 'The package contains a linked payload.');
      const name = join(prefix, entry.name),
        path = join(directory, entry.name);
      // The package's own files may be hard links into a package manager's store (pnpm on Linux).
      return entry.isDirectory() ? files(path, name) : [{ name, content: readPackageFile(path) }];
    });
}
function payload(source = SOURCE) {
  const entries = ['src', 'integrations', 'skills'].flatMap(name => files(join(source, name), name));
  // Installed hooks run from a standalone payload without package resolution. Ship the same parser
  // the installer uses so hook approval is checked against TOML, including quoted keys and comments.
  const parser = createRequire(import.meta.url).resolve('smol-toml');
  entries.push(
    { name: join('integrations', 'smol-toml.cjs'), content: readPackageFile(parser) },
    { name: join('integrations', 'smol-toml.LICENSE'), content: readPackageFile(join(dirname(parser), '..', 'LICENSE')) }
  );
  return { entries, hash: hash(entries) };
}
function ensureParents(path, created) {
  safePath(path);
  const missing = [];
  let parent = dirname(path);
  while (!existsSync(parent)) {
    missing.push(parent);
    parent = dirname(parent);
  }
  for (const dir of missing.reverse()) {
    mkdirSync(dir, { mode: 0o700 });
    created.push(dir);
  }
  safePath(path);
}
// A participant still marked active, or owning an in-flight request, blocks removal unless its host process is provably gone:
// the machine provably restarted since (its recorded host, or the record's own clock; see restarted(): a clock correction is
// not a restart), or no process has its recorded pid any more (ESRCH). A reused pid or a process of another user (EPERM) is
// always taken as possibly running.
function hostGone(host, now) {
  if (!Number.isSafeInteger(host?.pid) || host.pid <= 0 || typeof host.boot !== 'string') return false;
  if (restarted(host, now)) return true;
  try {
    process.kill(host.pid, 0);
    return false;
  } catch (e) {
    return e.code === 'ESRCH';
  }
}
export const STRANDED_AFTER_MINUTES = 60;
// Every request record of an installation that still holds participants or requests open, with a verdict:
//  gone: every owner's host is provably gone (restart or exited pid); it does not block removal.
//  idle: some owner has no host record (command-hook hosts: Codex, Claude Code), the record is older than the threshold and no
//        process of that CLI is running; it blocks removal until `hurry-up recover` closes it.
//  running: an owner's host process is alive, or the record is recent, or a CLI process is running; it blocks removal.
//  unreadable: the record cannot be read or validated; it blocks removal and is never changed automatically.
export function inspectRecords(
  install,
  {
    host,
    executable,
    now = Date.now(),
    olderThanMinutes = STRANDED_AFTER_MINUTES,
    processes = hostProcessRunning,
    machine = clock,
    onRunning,
    includeAwaiting = false
  } = {}
) {
  const directory = join(install, 'runtime', 'turns');
  if (!existsSync(directory)) return [];
  let current = null;
  try {
    current = machine();
  } catch {
    /* Unknown boot: no host is provably gone by a restart. */
  }
  let running;
  const cliRunning = () => {
    running ??= processes(host, executable);
    return running;
  };
  const found = [];
  for (const name of readdirSync(directory)
    .filter(n => n.endsWith('.json'))
    .sort()) {
    const record = { record: name.replace(/\.json$/, ''), path: join(directory, name) };
    try {
      const e = JSON.parse(read(record.path));
      check(e.checksum === hash(e.value), 'integrity', 'Record integrity check failed.');
      const value = e.value,
        state = value.state;
      const owners = [
        ...new Set([
          ...Object.entries(state?.people ?? {})
            .filter(([, p]) => p.active)
            .map(([agent]) => agent),
          ...Object.values(state?.inflight ?? {}),
          ...(includeAwaiting && value.awaiting && !value.closed ? [value.root.agent] : [])
        ])
      ];
      if (!value.pending && !owners.length) continue;
      const last = Math.max(
        state?.clock?.wall ?? 0,
        value.received?.wall ?? 0,
        ...(value.clarifications ?? []).map(c => c.received?.wall ?? 0)
      );
      const rebooted = Boolean(current && restarted(state?.clock ?? value.received, current));
      const gone = agent => rebooted || Boolean(current && hostGone(value.hosts?.[agent], current));
      const unrecorded = value.pending || owners.some(agent => !value.hosts?.[agent] && !gone(agent));
      const alive = owners.some(agent => value.hosts?.[agent] && !gone(agent));
      const old = last > 0 && now - last >= olderThanMinutes * 60000;
      const verdict =
        rebooted || (!value.pending && owners.every(gone))
          ? 'gone'
          : alive
            ? 'running'
            : unrecorded && old && cliRunning() === false
              ? 'idle'
              : 'running';
      if (verdict === 'running') onRunning?.(value, record.path);
      found.push({
        ...record,
        verdict,
        participants: owners.length,
        inflight: Object.keys(state?.inflight ?? {}).length,
        pending: value.pending === true,
        lastActivity: last ? new Date(last).toISOString() : null,
        reason:
          verdict === 'gone'
            ? rebooted
              ? 'the machine restarted since'
              : 'its host process exited'
            : verdict === 'idle'
              ? `no activity for ${Math.floor((now - last) / 60000)} minutes and no ${host} process is running`
              : alive
                ? 'its host process is still running'
                : !old
                  ? `recent activity (less than ${olderThanMinutes} minutes ago)`
                  : cliRunning() === null
                    ? 'running processes cannot be checked on this system'
                    : `a ${host} process is running`
      });
    } catch {
      found.push({ ...record, verdict: 'unreadable', reason: 'the record cannot be read or validated' });
    }
  }
  return found;
}
// Read only the installer's own folders. Use the same activity and
// integrity checks as recovery. Neither prompts nor session identities belong in a shell status bar.
export function liveStatus({ env = process.env, now = clock() } = {}) {
  const base = join(home(env), 'installations'),
    active = [];
  if (!existsSync(base)) return active;
  for (const name of readdirSync(safePath(base)).sort()) {
    const directory = join(base, name);
    try {
      const installation = JSON.parse(read(join(directory, 'installation.json')));
      if (!HOSTS.includes(installation?.host)) continue;
      const { host } = installation;
      const scope = installation.scope ?? JSON.parse(read(join(directory, 'receipt.json')))?.scope ?? 'global';
      const store = new Store(join(directory, 'runtime', 'turns'));
      inspectRecords(directory, {
        host,
        now: now.wall,
        machine: () => now,
        onRunning(receipt, path) {
          if (!limited(receipt) || receipt.root.host !== host || store.path(receipt.root) !== path) return;
          const state = receipt.state;
          if (!Object.values(state.people).some(person => person.active)) return;
          try {
            tick(state, now);
          } catch {
            // A clock correction can make the stored reading the most recent usable one.
          }
          active.push({ host, scope, snapshot: clockSnapshot(state), text: formatClock(state) });
        }
      });
    } catch {
      // An incomplete or unreadable installation must not hide other sessions.
    }
  }
  return active;
}
const writerName = name => /^\.lock-[0-9a-f]{64}$/.test(name);
function active(install, options, prune = false) {
  // While the installer holds the admission barrier, a writer either already
  // announced itself or will wait until it can see the removal marker.
  const turns = join(install, 'runtime', 'turns');
  if (existsSync(turns) && readdirSync(safePath(turns)).some(writerName)) return true;
  return foreignClaims(install, { prune }) || inspectRecords(install, options).some(r => r.verdict !== 'gone');
}
// Writer locks of an installation (and the shared installer lock) whose owners exited leave Hurry Up 'busy'.
function lockDirectories(install, state) {
  const runtime = join(install, 'runtime'),
    routing = join(state, 't3');
  const servers = existsSync(routing)
    ? readdirSync(safePath(routing), { withFileTypes: true })
        .filter(d => d.isDirectory() && /^[a-f0-9]{64}$/.test(d.name))
        .map(d => join(routing, d.name))
    : [];
  const writers = [join(runtime, 'turns'), join(runtime, 'bindings'), ...servers].flatMap(directory =>
    existsSync(directory)
      ? readdirSync(safePath(directory))
          .filter(writerName)
          .map(name => ({ directory, digest: name.slice(6) }))
      : []
  );
  return [
    join(state, 'command-results'),
    ...servers,
    join(state, 'installer-lock'),
    join(install, 'load-lock'),
    join(runtime, 'turns'),
    join(runtime, 'bindings'),
    join(runtime, 'observation-lock'),
    join(runtime, 'control-results')
  ]
    .map(directory => ({ directory }))
    .concat(writers);
}
// Diagnostic observations are separate from enforcement: a failed diagnostic write (recorded in diagnostics.json by the runtime)
// is reported here, and is 'failing' until a later observation is written successfully.
function diagnostics(install) {
  const runtime = join(install, 'runtime'),
    log = join(runtime, 'observations.jsonl');
  const files = [log, ...[1, 2].map(i => join(runtime, `observations.${i}.jsonl`))].filter(p => existsSync(p));
  const result = { observations: 'ok', bytes: files.reduce((n, p) => n + statSync(p).size, 0), files: files.length, lastFailure: null };
  try {
    const raw = read(join(runtime, 'diagnostics.json'));
    if (!raw) return result;
    const failure = JSON.parse(raw);
    result.lastFailure = { at: new Date(failure.at).toISOString(), code: String(failure.code), count: failure.count };
    if (!existsSync(log) || statSync(log).mtimeMs < failure.at) result.observations = 'failing';
  } catch {
    result.observations = 'failing';
  }
  return result;
}
function fileIdentity(path) {
  safePath(path);
  if (!existsSync(path)) return null;
  const s = lstatSync(path);
  return { dev: String(s.dev), ino: String(s.ino), birthtimeMs: s.birthtimeMs };
}
// Both skills can also come from the skills CLI (`pnpm dlx skills add slkiser/hurry-up`). It keeps one master copy in
// ~/.agents/skills (or <project>/.agents/skills) and links each agent's skills folder to it (or copies it with --copy). The
// content at a skill path, read through such links only to compare it: null when nothing is there, undefined when it cannot be
// read as a small regular file.
function skillText(path) {
  let real;
  try {
    real = realpathSync(path);
  } catch (e) {
    if (e.code !== 'ENOENT') return undefined;
    try {
      lstatSync(path);
      return undefined;
    } catch {
      return null;
    }
  }
  try {
    const s = statSync(real);
    return s.isFile() && s.size <= 1024 * 1024 ? readFileSync(real, 'utf8') : undefined;
  } catch {
    return undefined;
  }
}
// A shared MCP server can point at a different immutable payload when accounts update independently.
// Trust a different value only while another Antigravity receipt owns that exact registration.
function* receipts(state, except) {
  const base = join(state, 'installations');
  if (!existsSync(base)) return;
  for (const other of readdirSync(base).sort()) {
    if (other === except) continue;
    const path = join(base, other, 'receipt.json');
    let receipt;
    try {
      const raw = read(path);
      if (raw === null) continue;
      receipt = validateReceipt(JSON.parse(raw), state, other);
    } catch {
      // A damaged peer cannot prove ownership. Profile enumeration reports
      // the error, and prune uses its own strict scan before deleting anything.
      continue;
    }
    yield { receipt, path };
  }
}
const sameMcp = (a, b) => a.file === b.file && a.kind === 'json' && canonical(a.path) === canonical(b.path);
function sharedServer(state, edit, text) {
  if (matches(text, edit)) return edit;
  if (!text) return null;
  for (const { receipt } of receipts(state)) {
    if (receipt.host !== 'antigravity') continue;
    const owner = receipt.edits.find(e => sameMcp(e, edit) && matches(text, e));
    if (owner) return { ...owner, sharedMcp: true };
  }
  return null;
}
// An earlier build can still own a skill used by several profiles. Only refresh it
// when both the content and the original file identity match the owner's receipt.
function skillOwner(state, file, content) {
  for (const { receipt, path } of receipts(state)) {
    const edit = receipt.edits.find(e => e.skill && e.file === file && e.content === content);
    const created = receipt.createdFiles.find(f => f.path === file);
    if (edit && created?.identity && created.hash === hash(content) && !skillTakenOver(receipt, edit)) return path;
  }
}
// Replayable under the installer lock. Keep ownership with the existing profile
// and update the comparison hash in any profiles sharing that skill.
function refreshSkill(state, { file, content, previous, owner }) {
  const raw = read(owner),
    receipt = JSON.parse(raw);
  const edit = receipt.edits.find(e => e.skill && e.file === file);
  const created = receipt.createdFiles.find(f => f.path === file);
  const before = read(file),
    next = hash(content);
  check(edit && created?.identity && [previous, next].includes(hash(edit.content)), 'conflict', 'Shared skill ownership changed.');
  if (before !== content) {
    check(
      hash(before) === previous && canonical(fileIdentity(file)) === canonical(created.identity),
      'conflict',
      'Shared skill changed during upgrade.'
    );
    write(file, content, before);
  }
  if (edit.content !== content) {
    edit.content = content;
    created.hash = next;
    created.identity = fileIdentity(file);
    write(owner, canonical(receipt), raw);
  }
  for (const { receipt: peer, path } of receipts(state, receipt.id)) {
    const shared = peer.shared?.find(e => e.path === file && e.hash === previous);
    if (!shared) continue;
    shared.hash = next;
    write(path, canonical(peer), read(path));
  }
}
// A skill file that already holds exactly this content is used as it is and never owned: install does not write it and uninstall
// does not remove it. Any other file there is refused with how to resolve it; the owned-file protection is otherwise unchanged.
function adoptRegistrations(edits, state, previous) {
  const owned = [],
    shared = [],
    skillUpdates = [];
  for (const edit of edits) {
    if (edit.launcher && read(edit.file) === edit.content) {
      // The updating profile already pins this launcher's bytes and inode.
      // Retain that reference without adopting the file from a damaged peer.
      const existing = previous?.shared?.find(e => e.launcher && shares(e, edit));
      if (existing) {
        shared.push(existing);
        continue;
      }
      // A new reference needs proof from the original file owner.
      const owner = [...receipts(state)].some(
        ({ receipt }) =>
          receipt.edits.some(e => e.launcher && e.file === edit.file && e.content === edit.content) &&
          receipt.createdFiles.some(f => f.path === edit.file && canonical(f.identity) === canonical(fileIdentity(edit.file)))
      );
      check(owner, 'conflict', 'The session launcher is not owned by Hurry Up.');
      shared.push({ launcher: true, path: edit.file, hash: hash(edit.content) });
      continue;
    }
    if (edit.sharedMcp) {
      const server = sharedServer(state, edit, read(edit.file));
      if (server) {
        shared.push(server);
        continue;
      }
    }
    const found = edit.skill ? skillText(edit.file) : null;
    if (found === edit.content) {
      shared.push({ path: edit.file, hash: hash(edit.content) });
      continue;
    }
    const owner = typeof found === 'string' && skillOwner(state, edit.file, found);
    if (owner) {
      shared.push({ path: edit.file, hash: hash(edit.content) });
      skillUpdates.push({ file: edit.file, content: edit.content, previous: hash(found), owner });
      continue;
    }
    if (found !== null) {
      const skill = basename(dirname(edit.file));
      check(
        false,
        'conflict',
        `A different ${skill} skill already exists at ${edit.file}, perhaps from \`pnpm dlx skills add slkiser/hurry-up\` of another Hurry Up version. Hurry Up will not replace it. Update it with \`pnpm dlx skills update ${skill}\`, or remove it with \`pnpm dlx skills remove ${skill}\` (or delete the folder if you made it yourself), then install again.`
      );
    }
    owned.push(edit);
  }
  return { edits: owned, shared, skillUpdates };
}
// An owned skill that another installer later replaced with the same content (the skills CLI links or re-copies it): it is no
// longer Hurry Up's, so it is not a conflict and uninstall leaves it. Only receipts that recorded the file's identity can tell.
function skillTakenOver(receipt, edit) {
  if (!edit.skill || skillText(edit.file) !== edit.content) return false;
  const recorded = receipt.createdFiles?.find(f => f.path === edit.file)?.identity;
  let current;
  try {
    current = fileIdentity(edit.file);
  } catch {
    return true;
  } // Now reached through a link.
  return Boolean(recorded) && canonical(current) !== canonical(recorded);
}
const isAntigravityMcp = (receipt, edit) =>
  Boolean(edit.sharedMcp) ||
  (receipt.host === 'antigravity' && edit.kind === 'json' && canonical(edit.path) === canonical(['mcpServers', 'hurryup-antigravity']));
// Another installation may have adopted this skill or MCP entry. Transfer only what Hurry Up owns.
function shares(shared, edit) {
  return edit.sharedMcp
    ? shared.sharedMcp && sameMcp(shared, edit) && canonical(shared.value) === canonical(edit.value)
    : shared.path === edit.file && shared.hash === hash(edit.content);
}
function heirs(state, id, receipt) {
  const out = [];
  for (const rawEdit of receipt.edits) {
    // Earlier receipts own the same JSON key without the sharing flag.
    const edit = isAntigravityMcp(receipt, rawEdit) ? { ...rawEdit, sharedMcp: true } : rawEdit;
    if (
      !edit.sharedMcp &&
      !(
        (edit.skill || edit.launcher) &&
        !skillTakenOver(receipt, edit) &&
        receipt.createdFiles.some(f => f.path === edit.file) &&
        skillText(edit.file) === edit.content
      )
    )
      continue;
    for (const { receipt: theirs, path } of receipts(state, id)) {
      if ((theirs.shared ?? []).some(x => shares(x, edit))) {
        out.push({ edit, receiptPath: path });
        break;
      }
    }
  }
  return out;
}
function handOver(receipt, { edit: rawEdit, receiptPath }) {
  const edit = isAntigravityMcp(receipt, rawEdit) ? { ...rawEdit, sharedMcp: true } : rawEdit;
  const theirs = JSON.parse(read(receiptPath));
  if (!(theirs.shared ?? []).some(x => shares(x, edit))) return;
  theirs.shared = theirs.shared.filter(x => !shares(x, edit));
  theirs.edits = [...theirs.edits, edit];
  // Account symlinks outlive the installation. Keep the MCP file and remove only our key on the last uninstall.
  if (edit.skill || edit.launcher)
    theirs.createdFiles = [...theirs.createdFiles, { path: edit.file, hash: hash(edit.content), identity: fileIdentity(edit.file) }];
  const folders = receipt.createdDirectories.filter(d => edit.file.startsWith(d + sep) && !theirs.createdDirectories.includes(d));
  theirs.createdDirectories = [...theirs.createdDirectories, ...folders];
  write(receiptPath, canonical(theirs), read(receiptPath));
}
function validateReceipt(receipt, state, id) {
  const invalid = 'The installation receipt cannot be validated. Restore the original receipt before changing this profile.';
  const { host, scope, root, project, options } = receipt ?? {};
  const path = value => typeof value === 'string' && isAbsolute(value);
  const validEdit = e =>
    path(e?.file) &&
    ['file', 'json', 'json-array', 'toml'].includes(e.kind) &&
    (e.kind === 'file' ? typeof e.content === 'string' : Array.isArray(e.path) && e.value !== undefined);
  check(
    receipt?.version === 1 &&
      receipt.id === id &&
      HOSTS.includes(host) &&
      ['global', 'project'].includes(scope) &&
      typeof root === 'string' &&
      resolve(root) === root &&
      (scope === 'global' ? project === null : typeof project === 'string' && resolve(project) === project) &&
      id === hash({ host, scope, root, project }).slice(0, 24) &&
      options?.host === host &&
      options.scope === scope &&
      /^[a-f0-9]{64}$/.test(receipt.payloadHash) &&
      receipt.payload === join(state, 'payloads', receipt.payloadHash) &&
      Array.isArray(receipt.payloadFiles) &&
      Array.isArray(receipt.edits) &&
      receipt.edits.length &&
      receipt.edits.every(validEdit) &&
      Array.isArray(receipt.createdFiles) &&
      receipt.createdFiles.every(f => path(f?.path) && /^[a-f0-9]{64}$/.test(f.hash)) &&
      Array.isArray(receipt.createdDirectories) &&
      receipt.createdDirectories.every(path) &&
      Array.isArray(receipt.shared ?? []) &&
      (receipt.shared ?? []).every(e => (e?.sharedMcp ? validEdit(e) : path(e?.path) && /^[a-f0-9]{64}$/.test(e.hash))) &&
      (!options.executable || path(options.executable)),
    'integrity',
    invalid
  );
  return receipt;
}

function actionCommand(key, action, threshold) {
  const project = key.project ? ' --project ' + quote(key.project) : '';
  const older = threshold ? ' --older-than ' + threshold : '';
  return `hurry-up ${action} --host ${key.host} --scope ${key.scope} --yes --host-home ${quote(key.root)}${project}${older}`;
}

function runtimeHomes(o, env) {
  const home = profilePaths(o.scope === 'global' ? o : { host: o.host, scope: 'global' }, env).root;
  return o.runtimeHomes?.length
    ? o.runtimeHomes
    : [...new Set([home, o.shadowHomePath].filter(Boolean))].map(path => ({ home: path, executable: o.executable || 'codex' }));
}

// A receipt selects the original home even after the caller's environment
// changes, a provider is disabled or a project has fallen out of discovery.
export function installedProfiles({ host = 'all', scope, project, hostHome, profile } = {}, env = process.env) {
  const state = home(env),
    base = join(state, 'installations'),
    found = [];
  if (!existsSync(base)) return found;
  for (const id of readdirSync(safePath(base)).sort()) {
    const directory = join(base, id);
    try {
      const raw = read(join(directory, 'receipt.json'));
      if (raw === null && !existsSync(join(directory, 'journal.json'))) continue;
      const receipt = validateReceipt(JSON.parse(raw), state, id);
      if ((host !== 'all' && receipt.host !== host) || (scope && receipt.scope !== scope) || (project && receipt.project !== project))
        continue;
      const { options } = receipt;
      const homes = options.runtimeHomes ?? [];
      if (hostHome && ![receipt.root, options.hostHome, ...homes.map(h => h.home)].includes(hostHome)) continue;
      if (profile && ![receipt.root, ...(options.aliases ?? []), ...homes.map(h => h.home)].includes(profile)) continue;
      const selected = { ...options, hostHome: receipt.root, ...(receipt.project ? { project: receipt.project } : {}) };
      check(identity(selected, env).id === id, 'integrity', 'The installation home changed.');
      if (
        receipt.host === 'claude' &&
        receipt.scope === 'global' &&
        receipt.edits.some(e => e.path?.[0] === 'mcpServers' && dirname(e.file) !== receipt.root)
      )
        selected.userMcp = true;
      if (selected.mcp === undefined)
        selected.mcp = [...receipt.edits, ...(receipt.shared ?? [])].some(e => ['mcpServers', 'mcp_servers'].includes(e.path?.[0]));
      found.push({ options: selected, root: receipt.root, t3: Boolean(options.aliases?.length), installed: true, id });
    } catch {
      found.push({
        options: { host: 'unknown' },
        root: directory,
        error: new GuardError(
          'integrity',
          `Cannot validate the installation receipt in ${directory}. Restore it before changing this profile.`
        )
      });
    }
  }
  return found;
}

export function status(o, { env = process.env, discovery = discover, records = {} } = {}) {
  const key = identity(o, env),
    base = join(home(env), 'installations'),
    install = join(base, key.id),
    path = join(install, 'receipt.json');
  const c = contract(o.host),
    d = discovery(o.host, o.executable, env);
  const result = {
    host: o.host,
    scope: o.scope,
    installationId: key.id,
    root: key.root,
    project: key.project,
    repairCommand: actionCommand(key, 'update'),
    recoverCommand: actionCommand(key, 'recover', records.olderThanMinutes ?? STRANDED_AFTER_MINUTES),
    mcp: false,
    hostVersion: d.version,
    hostAvailable: d.available,
    registered: false,
    loaded: false,
    nativeVerified: false,
    conflicts: [],
    actions: [...c.actions],
    capabilities: c.capabilities,
    paths: [],
    recoveryRequired: existsSync(join(install, 'journal.json'))
  };
  result.observationPath = join(install, 'runtime', 'observations.jsonl');
  result.productBuildHash = productBuildHash(SOURCE);
  const raw = read(path);
  if (raw === null) return result;
  const receipt = validateReceipt(JSON.parse(raw), home(env), key.id);
  result.payload = receipt.payload;
  result.currentPayload = join(home(env), 'payloads', payload().hash);
  result.runtimeHome = key.root;
  result.aliases = receipt.options.aliases ?? [];
  result.removing = existsSync(join(install, 'runtime', 'turns', REMOVING));
  result.recoveryRequired ||= result.removing;
  result.topology = c.topology ?? 'builtin';
  result.paths = [...new Set(receipt.edits.map(e => e.file))];
  result.payloadHash = receipt.payloadHash;
  result.config = receipt.options;
  const servers = [...receipt.edits, ...(receipt.shared ?? [])].filter(e => ['mcpServers', 'mcp_servers'].includes(e.path?.[0]));
  result.mcp = receipt.options.mcp ?? Boolean(servers.length);
  const completeMcp = servers.length >= (receipt.options.includeProfileMcp ? 2 : 1);
  if (result.mcp && !completeMcp) result.conflicts.push({ reason: 'Missing MCP registration in receipt' });
  result.skillsVerified = true;
  // Older receipts could contain just the original skill. Leave those upgradeable.
  if (receipt.options.mcp !== undefined && receipt.options.activation !== 'automatic') {
    const skills = new Set([
      ...receipt.edits.filter(edit => edit.skill).map(edit => basename(dirname(edit.file))),
      ...(receipt.shared ?? []).filter(s => !s.sharedMcp && !s.launcher).map(s => basename(dirname(s.path)))
    ]);
    for (const name of ['hurry-up', 'persist'])
      if (!skills.has(name)) {
        result.skillsVerified = false;
        result.actions.push(`Missing ${name} skill registration. Reinstall Hurry Up for this profile.`);
      }
  }
  result.productConfigHash = productConfigHash(receipt.options);
  result.installedBuildHash = receipt.productBuildHash ?? null;
  const found = inspectRecords(install, { host: o.host, executable: o.executable, ...records });
  result.foreignClaims = foreignClaims(install);
  if (result.foreignClaims)
    result.actions.push('A helper request owned by another installation is still active. Finish it before updating or uninstalling.');
  result.active = result.foreignClaims || found.some(r => r.verdict !== 'gone');
  result.stranded = found.map(({ record, verdict, reason, participants, inflight, pending, lastActivity }) => ({
    record,
    verdict,
    reason,
    participants,
    inflight,
    pending,
    lastActivity
  }));
  result.locks = lockDirectories(install, home(env))
    .map(({ directory, digest }) => ({
      path: digest ? join(directory, '.lock-' + digest) : directory,
      ...lockState(directory, records.machine?.() ?? null, digest)
    }))
    .filter(l => l.state !== 'free')
    .map(({ path, state, pid, createdAt }) => ({ path, state, pid: pid ?? null, createdAt: createdAt ?? null }));
  for (const edit of receipt.edits)
    try {
      if (skillTakenOver(receipt, edit)) {
        result.actions.push(
          `The ${basename(dirname(edit.file))} skill at ${edit.file} was replaced by another installer (such as \`pnpm dlx skills add\`) with the same content. Hurry Up no longer manages it and uninstall leaves it.`
        );
        continue;
      }
      if (isAntigravityMcp(receipt, edit)) {
        const mcpLink = join(key.root, 'mcp_config.json');
        if (sharedFilePath(mcpLink) !== edit.file) {
          result.conflicts.push({ path: mcpLink, reason: 'owned registration link changed' });
          continue;
        }
      }
      if (!matches(read(edit.file), edit)) result.conflicts.push({ path: edit.file, reason: 'owned registration changed' });
    } catch {
      result.conflicts.push({ path: edit.file, reason: 'unreadable or invalid registration' });
    }
  for (const shared of receipt.shared ?? []) {
    if (shared.launcher) {
      // As with a shared skill, verify the file without listing it as owned by this profile.
      try {
        if (hash(read(shared.path)) === shared.hash) continue;
      } catch {
        // Report unavailable shared launchers along with other registration conflicts.
      }
      result.conflicts.push({ path: shared.path, reason: 'shared launcher changed' });
      continue;
    }
    if (shared.sharedMcp) {
      result.paths.push(shared.file);
      try {
        if (sharedFilePath(join(key.root, 'mcp_config.json')) === shared.file && matches(read(shared.file), shared)) continue;
      } catch {
        // A broken link or invalid JSON also makes the shared registration unavailable.
      }
      result.mcpVerified = false;
      result.actions.push(
        `The shared Antigravity MCP entry at ${shared.file} is missing or changed. Check the account's MCP configuration.`
      );
      continue;
    }
    const skill = basename(dirname(shared.path));
    const text = skillText(shared.path);
    if (typeof text !== 'string' || hash(text) !== shared.hash) {
      result.skillsVerified = false;
      result.actions.push(
        `The ${skill} skill at ${shared.path} is not managed by Hurry Up (it was already there, for example from \`pnpm dlx skills add\`) and is now ${typeof text === 'string' ? 'different from this Hurry Up version' : 'missing'}, so calling the skill may not work as described. Run \`pnpm dlx skills update ${skill}\`, or remove it and install Hurry Up again.`
      );
    }
  }
  if (receipt.edits.some(e => e.skill && result.conflicts.some(c => c.path === e.file))) result.skillsVerified = false;
  if (result.mcp)
    result.mcpVerified ??=
      completeMcp &&
      !result.conflicts.some(c => servers.some(server => c.path === server.file) || c.path === join(key.root, 'mcp_config.json'));
  if (!receipt.bootstrapHash && !checkPayload(receipt)) result.conflicts.push({ reason: 'installed payload changed' });
  if (receipt.productBuildHash) {
    try {
      const installedConfig = JSON.parse(read(join(install, 'installation.json')));
      if (o.host === 'codex' && !validGeneration(install, receipt, installedConfig))
        result.conflicts.push({ reason: 'installed bootstrap, generation pointer or payload changed' });
      if (!receipt.installationConfigHash || hash(installedConfig) !== receipt.installationConfigHash)
        result.conflicts.push({ reason: 'installed configuration changed' });
      else if (
        Array.isArray(installedConfig.launcherIdentity) &&
        !installedConfig.launcherIdentity.includes(launcherIdentity(join(locations(o, env).user, '.hurry-up', 'bin', 'hurry-up.mjs')))
      )
        result.conflicts.push({ reason: 'session launcher replaced' });
      else if (installedConfig.priceAs && installedConfig.capabilities?.usage) {
        result.priceAs = installedConfig.priceAs;
        result.actions.push(`Models without a price of their own are priced as ${installedConfig.priceAs} (--price-as).`);
      }
    } catch {
      result.conflicts.push({ reason: 'installed configuration unreadable or invalid' });
    }
  }
  result.registered = result.conflicts.length === 0 && result.mcpVerified !== false && result.skillsVerified;
  const loaded = read(join(install, 'loaded.json'));
  if (loaded) {
    try {
      const mark = JSON.parse(loaded);
      result.loaded = result.registered && mark.payloadHash === receipt.payloadHash && mark.installationId === key.id;
    } catch {
      result.conflicts.push({ reason: 'load receipt invalid' });
    }
  }
  if (o.host === 'claude') {
    try {
      const files = [join(key.root, 'settings.json'), join(key.root, 'settings.local.json')];
      if (files.some(path => JSON.parse(read(sharedFilePath(path)))?.disableAllHooks === true)) {
        result.disabled = true;
        result.actions.unshift('Claude Code hooks are disabled. Turn off disableAllHooks in this profile’s settings.');
      }
    } catch {
      // Existing JSONC registration handling reports malformed settings above.
    }
  }
  if (o.host === 'codex') {
    const hooks = registeredHooks(receipt, install);
    if (!hooks) result.conflicts.push({ reason: 'changed registration in receipt' });
    result.nodeUnavailable = !recordedNode('codex', receipt.edits);
    if (result.nodeUnavailable)
      result.actions.push('The recorded Node executable is unavailable. Update to select a new interpreter and reapprove hooks.');
    const homes = runtimeHomes(receipt.options, env).slice();
    for (const h of o.runtimeHomes ?? []) if (!homes.some(item => item.home === h.home && item.executable === h.executable)) homes.push(h);
    result.runtimeHome = homes[0].home;
    result.approvals = homes.map(h => codexTrust({ ...h, project: key.project, cwd: key.project, hooks, loaded: result.loaded }));
    for (const trust of [...result.approvals].reverse()) {
      if (trust.state.startsWith('approval required'))
        result.actions.unshift(`Run ${trust.command}, approve Hurry Up in /hooks, then start a fresh session.`);
      else if (trust.state === 'disabled') result.actions.unshift(`Enable hooks in config.toml and /hooks for ${trust.command}.`);
      else if (!trust.state.startsWith('approved')) result.actions.unshift(`Check hooks.json and config.toml for ${trust.command}.`);
    }
  }
  if (result.conflicts.length || result.recoveryRequired || result.nodeUnavailable) result.registered = false;
  if (!result.registered) result.loaded = false;
  if (result.mcp && o.host === 'claude') result.actions.push('Approve the Hurry Up MCP server when prompted.');
  result.diagnostics = diagnostics(install);
  if (result.diagnostics.observations === 'failing')
    result.actions.push(
      `Diagnostic observations could not be written (${result.diagnostics.lastFailure?.code ?? 'unreadable record'}). Limits are still enforced; check free disk space and the permissions of ${join(install, 'runtime')}.`
    );
  const count = verdict => found.filter(r => r.verdict === verdict).length,
    command = result.recoverCommand;
  if (count('idle'))
    result.actions.push(
      `${count('idle')} request record(s) have had no activity for ${records.olderThanMinutes ?? STRANDED_AFTER_MINUTES}+ minutes and no ${o.host} process is running, so their sessions are gone; they block uninstall and update. Run \`${command}\` to close them.`
    );
  if (count('running'))
    result.actions.push(
      `${count('running')} request record(s) may still be running (${[...new Set(found.filter(r => r.verdict === 'running').map(r => r.reason))].join('; ')}). Uninstall and update wait until those sessions end; exit them, then check status again.`
    );
  if (count('unreadable'))
    result.actions.push(
      `${count('unreadable')} request record(s) cannot be read or validated. Hurry Up will not change them; they block uninstall and update.`
    );
  if (count('gone'))
    result.actions.push(
      `${count('gone')} request record(s) belong to sessions that provably ended; they do not block uninstall. \`${command}\` tidies them.`
    );
  if (result.locks.some(l => l.state === 'stale'))
    result.actions.push(`A writer lock was left by a process that exited, so Hurry Up reports busy. Run \`${command}\` to remove it.`);
  if (result.locks.some(l => l.state === 'unverifiable'))
    result.actions.push(
      'A writer lock has no verifiable owner. Hurry Up will not remove it; if no Hurry Up or CLI process is running, remove the reported lock directory by hand.'
    );
  // The running CLI version against the versions this installation's contract was checked with.
  result.checkedVersions = [...c.versions];
  result.hostSupported = d.version === null ? null : result.checkedVersions.includes(d.version);
  if (result.hostSupported === false) {
    const tested = result.checkedVersions.length
      ? `this Hurry Up was tested with ${result.checkedVersions.join(', ')}`
      : 'no live CLI version has been tested yet (upstream-docs contract)';
    result.actions.unshift(
      `UNTESTED CLI VERSION: ${o.host} ${d.version} is installed; ${tested}. Its limits are enforced anyway. Where Hurry Up reads the running CLI's version, a request that sets a limit names the untested version; where it finds that something it reads has changed, the request says what it cannot do (for example, that its cost is unknown).`
    );
  } else if (result.hostSupported === null)
    result.actions.push(
      d.available
        ? `The ${o.host} CLI was found, but Hurry Up could not read its version.`
        : `The ${o.host} CLI could not be found to check its version (use --executable if it is not on PATH).`
    );
  else if (d.version !== receipt.hostVersion)
    result.actions.push(`The ${o.host} CLI changed from ${receipt.hostVersion} to ${d.version}, a tested version.`);
  if (result.recoveryRequired)
    result.actions.push(
      result.removing && !existsSync(join(install, 'journal.json'))
        ? `Orphan removing marker. Run ${result.repairCommand}.`
        : 'An interrupted transaction needs recovery. Repeat the original install or uninstall command with --yes.'
    );
  if (result.conflicts.length || result.installedBuildHash !== result.productBuildHash || result.nodeUnavailable)
    result.actions.push(`Resolve any conflicts, then run ${result.repairCommand}.`);
  return result;
}
// Diff by registration slot. Preserve unchanged settings byte-for-byte and
// retain ownership of a whole file only while its original bytes still match.
const sameSlot = (a, b) => a.file === b.file && a.kind === b.kind && canonical(a.path) === canonical(b.path);
function applyPlan(text, plan) {
  if (plan.remove) return null;
  for (const { previous, desired } of plan.operations) {
    text = previous && desired ? replace(text, previous, desired) : change(text, desired ?? previous, !desired);
  }
  return text;
}
function planRegistrations(previous, desired, state) {
  const old = previous?.edits.filter(e => !skillTakenOver(previous, e)) ?? [];
  const held = previous ? heirs(state, previous.id, previous) : [];
  const retained = [],
    additions = [],
    updates = [];
  for (const edit of desired) {
    const prior = old.find(e => sameSlot(e, edit));
    if (!prior) additions.push(edit);
    else if (isAntigravityMcp(previous, prior) && held.some(h => h.edit.file === edit.file)) retained.push({ ...prior, sharedMcp: true });
    else {
      if (prior.skill && prior.content !== edit.content) {
        const owner = skillOwner(state, edit.file, prior.content);
        check(owner, 'conflict', 'The installed skill changed ownership.');
        updates.push({ file: edit.file, content: edit.content, previous: hash(prior.content), owner });
      }
      retained.push(edit);
    }
  }
  const adopted = adoptRegistrations(additions, state, previous);
  const edits = [...retained, ...adopted.edits];
  const handed = held.filter(h => !edits.some(e => sameSlot(e, h.edit)));
  const plans = new Map();
  const created = new Set(
    (previous?.createdFiles ?? []).filter(f => old.some(e => e.file === f.path) && hash(read(f.path)) === f.hash).map(f => f.path)
  );
  function operation(previous, desired) {
    const file = (previous ?? desired).file;
    if (!plans.has(file)) plans.set(file, { file, operations: [] });
    plans.get(file).operations.push(JSON.parse(canonical({ previous, desired })));
  }
  for (const prior of old) {
    if (handed.some(h => sameSlot(prior, h.edit))) continue;
    const next = edits.find(e => sameSlot(e, prior));
    operation(prior, next);
  }
  for (const edit of adopted.edits) operation(null, edit);
  for (const plan of plans.values()) {
    const before = read(plan.file);
    plan.beforeHash = hash(before);
    plan.remove = created.has(plan.file) && plan.operations.every(op => !op.desired);
    const after = applyPlan(before, plan);
    plan.afterHash = hash(after);
    if (before === null) created.add(plan.file);
  }
  return {
    edits,
    shared: adopted.shared,
    skillUpdates: [...updates, ...adopted.skillUpdates],
    handed,
    plans: [...plans.values()],
    createdDirectories: previous?.createdDirectories ?? [],
    createdFiles: [...created].filter(file => edits.some(e => e.file === file))
  };
}
function checkPlan(plan, before = read(plan.file)) {
  if (hash(before) === plan.afterHash) return;
  check(
    hash(before) === plan.beforeHash && hash(applyPlan(before, plan)) === plan.afterHash,
    'conflict',
    'A registration changed during installation. Restore the original setting before retrying.'
  );
}
function writePlan(plan, journal) {
  const before = read(plan.file);
  if (hash(before) === plan.afterHash) return;
  checkPlan(plan, before);
  if (plan.remove || plan.afterHash === hash(null)) unlinkSync(safePath(plan.file));
  else {
    ensureParents(plan.file, journal.createdDirectories);
    write(plan.file, applyPlan(before, plan), before);
  }
}
function immutable(file, text) {
  const raw = read(file);
  if (raw === null) write(file, text, null);
  else check(raw === text, 'integrity', 'A staged immutable generation changed.');
}
function stageGeneration(directory, config, receipt, previous) {
  const configText = canonical(config),
    receiptText = canonical(receipt);
  const manifest = canonical({ version: 1, id: receipt.id, config: hash(configText), receipt: hash(receiptText) });
  const pointer = { version: 1, id: receipt.id, generation: hash(manifest), payloadHash: receipt.payloadHash };
  const folder = privateDirectory(join(directory, 'generations', pointer.generation));
  immutable(join(folder, 'installation.json'), configText);
  immutable(join(folder, 'receipt.json'), receiptText);
  immutable(join(folder, 'manifest.json'), manifest);
  generation(directory, pointer);
  if (previous && previous.generation !== pointer.generation) {
    const { previous: _previous, ...rollback } = previous;
    pointer.previous = rollback;
  }
  return pointer;
}
function clearRemoval(directory) {
  const marker = join(directory, 'runtime', 'turns', REMOVING);
  if (read(marker) !== null) unlinkSync(marker);
}

export function install(o, { env = process.env, source = SOURCE, checkpoint = () => {}, discovery = discover, records = {} } = {}) {
  const d = discovery(o.host, o.executable, env);
  requireCapabilities(d, o);
  const dryRun = o.dryRun === true;
  o = { ...o, mcp: o.mcp === true && !['pi', 'opencode'].includes(o.host) };
  delete o.dryRun;
  if (!o.mcp) delete o.includeProfileMcp;
  if (o.host === 'codex') o.runtimeHomes = runtimeHomes(o, env);
  if (o.host === 'claude' && o.scope === 'global' && !o.hostHome && !env.CLAUDE_CONFIG_DIR) o.userMcp = true;
  const plugin = pluginEnabled(o, env);
  if (plugin) {
    const profile = locations(o.scope === 'global' ? o : { host: o.host, scope: 'global' }, env).root;
    const command =
      o.host === 'codex'
        ? `CODEX_HOME=${quote(profile)} codex plugin remove`
        : `CLAUDE_CONFIG_DIR=${quote(profile)} claude plugin uninstall`;
    return {
      ...status(o, { env, discovery }),
      skipped: 'plugin',
      warning: `Legacy plugin ${plugin.key} is enabled in ${plugin.file}. Run ${command} ${plugin.key} and repeat the install.`
    };
  }
  const key = identity(o, env),
    state = home(env),
    directory = join(state, 'installations', key.id);
  const receiptPath = join(directory, 'receipt.json'),
    journalPath = join(directory, 'journal.json');
  const pointerPath = join(directory, 'current.json'),
    configPath = join(directory, 'installation.json');
  const build = payload(source),
    target = join(state, 'payloads', build.hash);
  const portableBuild = productBuildHash(source),
    configuration = productConfigHash(o);
  const codex = o.host === 'codex';
  const bootstrap = join(directory, 'codex-hook.mjs');
  const busy = `Finish active or unsettled requests before updating. For abandoned sessions run ${actionCommand(key, 'recover', records.olderThanMinutes ?? STRANDED_AFTER_MINUTES)}.`;
  function plan() {
    const current = status(o, { env, discovery, records });
    const raw = read(receiptPath),
      previous = raw === null ? null : validateReceipt(JSON.parse(raw), state, key.id);
    const saved = read(journalPath);
    const node = (codex && previous && recordedNode('codex', previous.edits)) || process.execPath;
    const edits = recipe(o, directory, target, env, node);
    const approvalImpact = codex ? (previous?.bootstrapHash && !current.nodeUnavailable ? 'preserved' : 'approval required') : undefined;
    const preview = {
      ...current,
      config: o,
      payload: target,
      productConfigHash: configuration,
      paths: [...new Set(edits.map(e => e.file))],
      payloadHash: build.hash,
      dryRun,
      mcp: o.mcp,
      approvalImpact
    };
    let journal;
    if (saved !== null) {
      journal = JSON.parse(saved);
      check(
        journal.kind === 'install' &&
          journal.id === key.id &&
          journal.payloadHash === build.hash &&
          journal.productBuildHash === portableBuild &&
          optionsKey(journal.options) === optionsKey(o),
        'conflict',
        'An interrupted transaction belongs to a different request. Repeat its original command.'
      );
      // A crash after the receipt write has no edits left to replay. This
      // also finishes receipts written by the previous installer format.
      if (
        previous &&
        !current.conflicts.length &&
        previous.payloadHash === journal.payloadHash &&
        previous.productBuildHash === journal.productBuildHash &&
        optionsKey(previous.options) === optionsKey(journal.options) &&
        canonical(previous.edits) === canonical(journal.edits)
      )
        return { preview: { ...preview, outcome: 'updated' }, finalize: true };
      check(Array.isArray(journal.plans), 'conflict', 'Complete the interrupted install with the original installer.');
      for (const item of journal.plans) checkPlan(item);
    } else {
      check(!current.conflicts.length, 'conflict', 'The old owned registration changed. Resolve its conflict before updating.');
      if (
        previous &&
        previous.payloadHash === build.hash &&
        previous.productBuildHash === portableBuild &&
        optionsKey(previous.options) === optionsKey(o) &&
        (!codex || (previous.bootstrapHash && !current.nodeUnavailable))
      ) {
        check(current.registered || current.removing, 'conflict', 'Repair the reported registration conflict.');
        return { preview: { ...preview, outcome: current.removing ? 'updated' : 'unchanged' }, finalize: current.removing };
      }
      let registration;
      try {
        registration = planRegistrations(previous, edits, state);
      } catch (error) {
        if (!previous) throw error;
        throw new GuardError(
          'conflict',
          `The updated installation cannot be applied: ${error.message} The current installation was left unchanged.`
        );
      }
      journal = {
        version: 1,
        kind: 'install',
        id: key.id,
        payloadHash: build.hash,
        productBuildHash: portableBuild,
        options: o,
        replacing: Boolean(previous),
        previous: codex ? JSON.parse(read(pointerPath)) : null,
        hostVersion: d.version,
        approvalImpact,
        ...registration
      };
    }
    if (journal.replacing) {
      check(!current.active, 'active', busy);
      check(
        !current.locks.some(lock => lock.path === join(directory, 'runtime', 'turns') && lock.state !== 'free'),
        'locked',
        `The request records are locked. Check status or run ${current.recoverCommand}.`
      );
    }
    if (codex) {
      const existing = read(bootstrap);
      check(
        existing === null || (existing === bootstrapSource() && Boolean(saved || previous?.bootstrapHash)),
        'conflict',
        'The Codex bootstrap is not owned by this installation.'
      );
    }
    for (const entry of build.entries) {
      const staged = read(join(target, entry.name));
      check(staged === null || staged === entry.content, 'integrity', 'A staged immutable payload changed.');
    }
    return {
      preview: { ...preview, outcome: journal.replacing ? 'updated' : 'installed', approvalImpact: journal.approvalImpact },
      journal,
      saved,
      previous
    };
  }
  if (dryRun) return plan().preview;
  privateDirectory(state);
  const applied = locked(join(state, 'installer-lock'), () => {
    const { preview, journal, saved, previous, finalize } = plan();
    const outcome = { outcome: preview.outcome, approvalImpact: preview.approvalImpact };
    const finish = () => {
      clearRemoval(directory);
      if (read(journalPath) !== null) unlinkSync(journalPath);
      return outcome;
    };
    if (!journal) return finalize ? finish() : outcome;
    privateDirectory(directory);
    const apply = () => {
      if (journal.replacing) check(!active(directory, { host: o.host, executable: o.executable, ...records }), 'active', busy);
      if (saved === null) {
        write(journalPath, canonical(journal), null);
        checkpoint('journal');
      }
      privateDirectory(target);
      for (const entry of build.entries) {
        const path = join(target, entry.name);
        if (read(path) === null) {
          ensureParents(path, []);
          write(path, entry.content, null);
        }
      }
      const payloadFiles = build.entries.map(e => ({ name: e.name, hash: hash(e.content) }));
      verifyPayload(target, payloadFiles, build.hash);
      if (codex) immutable(bootstrap, bootstrapSource());
      const launcher = [...journal.edits, ...journal.shared].find(e => e.launcher);
      const launcherFile = launcher.file ?? launcher.path;
      const launcherPlan = journal.plans.find(p => p.file === launcherFile);
      if (launcherPlan) writePlan(launcherPlan, journal);
      check(
        hash(read(launcherFile)) === (launcher.hash ?? hash(launcher.content)),
        'conflict',
        'The session launcher changed during installation.'
      );
      const integration = {
        version: 1,
        installationId: key.id,
        t3Routing: 1,
        host: o.host,
        scope: key.scope,
        ...(key.project ? { projectDir: key.project } : {}),
        hostVersion: journal.hostVersion,
        payloadHash: build.hash,
        productBuildHash: portableBuild,
        productConfigHash: configuration,
        directory,
        runtimeDirectory: join(directory, 'runtime'),
        launcherIdentity: [launcherIdentity(join(source, 'bin', 'hurry-up.mjs')), launcherIdentity(launcherFile)],
        activation: o.activation,
        mcp: o.mcp,
        config: config(o.runtimeConfig),
        capabilities: d.contract.capabilities,
        ...(o.pricingMap ? { pricingMap: o.pricingMap } : {}),
        ...(o.priceAs ? { priceAs: o.priceAs } : {})
      };
      const receipt = {
        version: 1,
        ...key,
        hostVersion: journal.hostVersion,
        payload: target,
        payloadHash: build.hash,
        productBuildHash: portableBuild,
        productConfigHash: configuration,
        installationConfigHash: hash(integration),
        payloadFiles,
        options: journal.options,
        edits: journal.edits,
        shared: journal.shared,
        ...(codex ? { bootstrapHash: hash(bootstrapSource()) } : {})
      };
      // A generation contains the frozen runtime receipt. Mutable ownership of
      // shared files lives only in the installer receipt outside the generation.
      const pointer = codex && stageGeneration(directory, integration, receipt, journal.previous);
      checkpoint('payload');
      for (const item of journal.plans) checkPlan(item);
      for (const item of journal.handed) handOver(previous, item);
      for (const update of journal.skillUpdates) refreshSkill(state, update);
      const loaded = join(directory, 'loaded.json');
      if (read(loaded) !== null) unlinkSync(loaded);
      if (read(configPath) !== canonical(integration)) write(configPath, canonical(integration));
      if (pointer && read(pointerPath) !== canonical(pointer)) write(pointerPath, canonical(pointer));
      checkpoint('pointer');
      for (const [index, item] of journal.plans.entries()) {
        writePlan(item, journal);
        write(journalPath, canonical(journal));
        checkpoint(`registration:${index}`);
      }
      receipt.createdDirectories = journal.createdDirectories;
      receipt.createdFiles = journal.createdFiles.map(path => ({
        path,
        hash: journal.plans.find(p => p.file === path).afterHash,
        ...(journal.edits.some(e => (e.skill || e.launcher) && e.file === path) ? { identity: fileIdentity(path) } : {})
      }));
      write(receiptPath, canonical(receipt));
      checkpoint('receipt');
      return finish();
    };
    // Serialize replacement with admission. No uninstall or removal marker is
    // needed, and a hook can read either complete generation during the swap.
    return journal.replacing ? locked(join(directory, 'runtime', 'turns'), apply) : apply();
  });
  return { ...status(o, { env, discovery }), ...applied };
}
// --purge: after removal, delete this installation's local records too (request records, diagnostics, pricing cache). Only when
// no request can still be running; the shared immutable payloads stay for other installations.
function purge(directory, o) {
  if (!existsSync(directory)) return false;
  check(
    !active(directory, { host: o.host, executable: o.executable }),
    'active',
    'This installation still owns active or unsettled requests; its records were not purged. `hurry-up recover` closes the ones whose sessions are gone.'
  );
  check(
    !existsSync(join(directory, 'receipt.json')) && !existsSync(join(directory, 'journal.json')),
    'conflict',
    'The installation is still registered or mid-transaction; its records were not purged.'
  );
  safePath(directory);
  rmSync(directory, { recursive: true });
  return true;
}
export function uninstall(o, { env = process.env, checkpoint = () => {}, discovery = discover } = {}) {
  const current = status(o, { env, discovery }),
    key = identity(o, env),
    state = home(env),
    directory = join(state, 'installations', key.id);
  const receiptPath = join(directory, 'receipt.json'),
    journalPath = join(directory, 'journal.json'),
    raw = read(receiptPath);
  if (!raw) {
    if (current.recoveryRequired) {
      const journal = JSON.parse(read(journalPath));
      check(journal.kind === 'uninstall' && journal.finalized, 'conflict', 'Complete the interrupted install before uninstalling.');
      if (!o.dryRun)
        locked(join(state, 'installer-lock'), () => {
          unlinkSync(journalPath);
        });
    }
    if (o.purge && !o.dryRun) {
      const purged = locked(join(state, 'installer-lock'), () => purge(directory, o));
      return {
        ...current,
        recoveryRequired: false,
        purged,
        actions: purged ? ['Local Hurry Up records for this installation were removed.'] : current.actions
      };
    }
    return { ...current, recoveryRequired: false };
  }
  const busy = `This installation still owns active or unsettled requests. Finish running sessions before uninstalling. For abandoned sessions run ${current.recoverCommand}.`;
  check(!active(directory, { host: o.host, executable: o.executable }), 'active', busy);
  if (o.dryRun) return { ...current, dryRun: true };
  checkpoint('checked');
  return locked(join(state, 'installer-lock'), () => {
    check(read(receiptPath) === raw, 'conflict', 'The installation changed before removal. Check status and retry.');
    // A request can start between the check above and the removal. Under the admission barrier, nothing may be active and the removal is marked: from then on a new request reads as if Hurry Up were not
    // installed. The mark is withdrawn if the removal does not begin.
    const turns = join(directory, 'runtime', 'turns'),
      marker = join(turns, REMOVING);
    locked(turns, () => {
      check(!active(directory, { host: o.host, executable: o.executable }, true), 'active', busy);
      write(marker, 'removing', read(marker));
    });
    let begun = false;
    try {
      checkpoint('marked');
      const receipt = JSON.parse(raw);
      let journal;
      const saved = read(journalPath);
      if (saved) {
        journal = JSON.parse(saved);
        check(journal.kind === 'uninstall', 'conflict', 'Complete the interrupted install before uninstalling.');
      } else {
        check(!current.conflicts.length, 'conflict', 'Owned settings or payload changed. Uninstall did not remove anything.');
        const handed = heirs(state, key.id, receipt);
        const kept = new Set([
          ...receipt.edits.filter(edit => skillTakenOver(receipt, edit)).map(edit => edit.file),
          ...handed.map(h => h.edit.file)
        ]);
        const removeFiles = receipt.createdFiles.filter(f => !kept.has(f.path) && hash(read(f.path)) === f.hash).map(f => f.path);
        const plans = new Map();
        for (const edit of [...receipt.edits].reverse()) {
          if (kept.has(edit.file)) continue;
          const plan = plans.get(edit.file) ?? {
            file: edit.file,
            beforeHash: hash(read(edit.file)),
            identity: fileIdentity(edit.file),
            after: read(edit.file)
          };
          if (removeFiles.includes(edit.file)) plan.after = null;
          else plan.after = change(plan.after, edit, true);
          plans.set(edit.file, plan);
        }
        journal = {
          kind: 'uninstall',
          completed: [],
          plans: [...plans.values()],
          handed: handed.map(h => ({ file: h.edit.file, receiptPath: h.receiptPath }))
        };
        write(journalPath, canonical(journal));
        begun = true;
        checkpoint('journal');
      }
      begun = true;
      // Hand shared registrations over before anything is removed (a retried removal repeats this harmlessly).
      for (const h of journal.handed ?? []) {
        const edit = receipt.edits.find(e => e.file === h.file);
        if (edit) handOver(receipt, { edit, receiptPath: h.receiptPath });
      }
      checkpoint('handed');
      for (const [index, plan] of journal.plans.entries()) {
        if (journal.completed.includes(index)) continue;
        const before = read(plan.file);
        if (hash(before) !== hash(plan.after)) {
          check(
            hash(before) === plan.beforeHash && canonical(fileIdentity(plan.file)) === canonical(plan.identity),
            'conflict',
            'A configuration changed during removal. Remaining settings were preserved.'
          );
          if (plan.after === null) {
            safePath(plan.file);
            unlinkSync(plan.file);
          } else write(plan.file, plan.after, before);
        }
        checkpoint(`write:${index}`);
        journal.completed.push(index);
        write(journalPath, canonical(journal));
        checkpoint(`registration:${index}`);
      }
      // A directory that is now a link (another installer replaced it) is not removed through the link.
      for (const path of [...receipt.createdDirectories].reverse())
        try {
          safePath(path);
          rmdirSync(path);
        } catch (e) {
          if (!['ENOENT', 'ENOTEMPTY', 'EEXIST', 'path'].includes(e.code)) throw e;
        }
      journal.finalized = true;
      write(journalPath, canonical(journal));
      // The mark stays: a host process that still has Hurry Up loaded (an in-process extension) admits no new budget after the
      // removal either. Installing again clears it; --purge removes it with the records.
      if (receipt.bootstrapHash) {
        for (const name of ['current.json', 'codex-hook.mjs']) {
          const file = join(directory, name);
          if (read(file) !== null) unlinkSync(file);
        }
      }
      unlinkSync(receiptPath);
      checkpoint('receipt-removed');
      unlinkSync(journalPath);
      const purged = o.purge === true && purge(directory, o);
      return {
        ...current,
        registered: false,
        loaded: false,
        purged,
        actions: [
          purged
            ? 'Restart the CLI. Local Hurry Up records for this installation were removed.'
            : `Restart the CLI. Local request records and diagnostics are kept in ${directory}; add --purge to remove them.`
        ],
        conflicts: []
      };
    } catch (error) {
      // Nothing was removed yet (a conflict, say): the installation keeps working. Once removal began, new requests stay
      // unenforced until it is completed.
      if (!begun)
        try {
          unlinkSync(marker);
        } catch {
          /* Already gone. */
        }
      throw error;
    }
  });
}

// Closes request records whose sessions are provably gone (verdict gone or idle, re-checked under the record lock) and removes
// writer locks whose owners provably exited. Registrations, settings and running or unreadable records are never touched.
export function recover(o, { env = process.env, discovery = discover, records = {} } = {}) {
  const key = identity(o, env),
    state = home(env),
    install = join(state, 'installations', key.id),
    options = { host: o.host, executable: o.executable, ...records, includeAwaiting: true };
  const locks = [],
    closed = [],
    kept = [];
  for (const { directory, digest } of lockDirectories(install, state)) {
    const found = lockState(directory, options.machine?.() ?? null, digest);
    if (found.state === 'stale') {
      if (!o.dryRun) recoverLock(directory, options.machine?.() ?? null, digest);
      locks.push(digest ? join(directory, '.lock-' + digest) : directory);
    }
  }
  const turns = join(install, 'runtime', 'turns');
  for (const candidate of inspectRecords(install, options)) {
    if (!['gone', 'idle'].includes(candidate.verdict)) {
      kept.push({ record: candidate.record, verdict: candidate.verdict, reason: candidate.reason });
      continue;
    }
    if (o.dryRun) {
      closed.push({ record: candidate.record, verdict: candidate.verdict, reason: candidate.reason });
      continue;
    }
    locked(
      turns,
      () => {
        const current = inspectRecords(install, options).find(r => r.record === candidate.record);
        if (!current || !['gone', 'idle'].includes(current.verdict)) {
          if (current) kept.push({ record: current.record, verdict: current.verdict, reason: current.reason });
          return;
        }
        const raw = read(current.path),
          e = JSON.parse(raw);
        check(e.checksum === hash(e.value), 'integrity', 'A request record changed during recovery.');
        const value = e.value,
          people = Object.entries(value.state?.people ?? {})
            .filter(([, p]) => p.active)
            .map(([agent]) => agent),
          inflight = Object.keys(value.state?.inflight ?? {});
        for (const agent of people) value.state.people[agent].active = false;
        if (value.state) value.state.inflight = {};
        if (value.pending) value.pending = false;
        // Question receipts use the reason to suppress a clarification-cap announcement.
        value.closed = value.awaiting ? { reason: 'recovered', at: Date.now() } : true;
        if (value.awaiting) value.awaiting = false;
        invalidateControl(value);
        value.recovered = true;
        value.recoveredTerminal = true;
        value.recovery = {
          at: Date.now(),
          verdict: current.verdict,
          reason: current.reason,
          participants: people.length,
          inflight: inflight.length
        };
        write(current.path, canonical({ checksum: hash(value), value }), raw);
        closed.push({ record: current.record, verdict: current.verdict, reason: current.reason });
      },
      2000,
      candidate.record
    );
  }
  if (!o.dryRun && existsSync(join(install, 'runtime', 'foreign-claims.json')))
    locked(turns, () => foreignClaims(install, { prune: true }));
  return { ...status(o, { env, discovery, records }), recovered: { records: closed, locks, kept }, dryRun: o.dryRun === true };
}

// Older immutable payloads predate a separate generation manifest. Recreate
// the original ordered package digest from disk, including the appended parser.
function pruneCandidate(path, digest) {
  const entries = ['src', 'integrations', 'skills'].flatMap(name => files(join(path, name), name));
  const parser = ['smol-toml.cjs', 'smol-toml.LICENSE'].map(name => join('integrations', name));
  const ordered = [...entries.filter(e => !parser.includes(e.name)), ...parser.flatMap(name => entries.filter(e => e.name === name))];
  verifyPayload(
    path,
    ordered.map(e => ({ name: e.name, hash: hash(e.content) })),
    digest
  );
}
export function prune({ dryRun = false, yes = false } = {}, { env = process.env } = {}) {
  check(dryRun || yes, 'arguments', 'Use prune --dry-run to preview or prune --yes to delete unreferenced payloads.');
  const state = home(env),
    base = join(state, 'installations'),
    payloads = join(state, 'payloads');
  const result = { dryRun, candidates: [], removed: [], retained: [] };
  if (!existsSync(state)) return result;
  return locked(join(state, 'installer-lock'), () => {
    const live = new Set();
    const scan = text => {
      for (const match of text.matchAll(/payloads(?:[\\/]+|%2[fF])([a-f0-9]{64})/g)) live.add(match[1]);
    };
    try {
      for (const id of existsSync(base) ? readdirSync(safePath(base)).sort() : []) {
        const directory = safePath(join(base, id));
        check(/^[a-f0-9]{24}$/.test(id) && lstatSync(directory).isDirectory(), 'integrity', 'Invalid installation directory.');
        const journal = read(join(directory, 'journal.json'));
        // Even a parseable journal can be between two filesystem operations.
        check(journal === null, 'integrity', 'An installation is mid-transaction.');
        const raw = read(join(directory, 'receipt.json')),
          pointer = read(join(directory, 'current.json'));
        if (raw === null) {
          check(pointer === null && read(join(directory, 'runtime', 'turns', REMOVING)) !== null, 'integrity', 'Incomplete installation.');
          continue;
        }
        const receipt = validateReceipt(JSON.parse(raw), state, id);
        const config = JSON.parse(read(join(directory, 'installation.json')));
        check(
          receipt.installationConfigHash === hash(config) &&
            config.payloadHash === receipt.payloadHash &&
            config.installationId === id &&
            config.directory === directory &&
            config.host === receipt.host &&
            checkPayload(receipt),
          'integrity',
          'Invalid installation.'
        );
        live.add(receipt.payloadHash);
        scan(raw);
        if (pointer !== null || receipt.bootstrapHash) {
          check(receipt.host === 'codex' && validGeneration(directory, receipt, config), 'integrity', 'Invalid generation.');
          const current = JSON.parse(pointer);
          if (current.previous) {
            const previous = generation(directory, current.previous);
            live.add(previous.receipt.payloadHash);
            scan(canonical(previous.receipt));
          }
        }
        for (const edit of [...receipt.edits, ...(receipt.shared ?? [])]) {
          if (edit.skill || edit.launcher || (!edit.kind && edit.path)) {
            const text = skillText(edit.file ?? edit.path);
            check(typeof text === 'string' && hash(text) === (edit.hash ?? hash(edit.content)), 'integrity', 'Changed shared file.');
            continue;
          }
          const text = read(edit.file);
          check(text !== null && matches(text, edit), 'integrity', 'Missing or changed managed registration.');
          scan(text);
        }
      }
      if (!existsSync(payloads)) return result;
      for (const digest of readdirSync(safePath(payloads)).sort()) {
        const path = join(payloads, digest);
        if (!/^[a-f0-9]{64}$/.test(digest) || live.has(digest)) {
          result.retained.push(path);
          continue;
        }
        safePath(path);
        pruneCandidate(path, digest);
        result.candidates.push(path);
      }
    } catch {
      throw new GuardError(
        'integrity',
        'Prune stopped. A receipt, registration, journal, generation or payload is incomplete or unreadable. No payload was removed. Run hurry-up status.'
      );
    }
    if (!dryRun)
      for (const path of result.candidates) {
        rmSync(path, { recursive: true });
        result.removed.push(path);
      }
    return result;
  });
}
