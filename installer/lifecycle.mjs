import { foreignClaims } from '../integrations/ownership.mjs';
import { createRequire } from 'node:module';
import { identity, checkPayload } from '../integrations/registration.mjs';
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
import { join, dirname, resolve, sep, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hash, canonical, check, restarted } from '../src/value.mjs';
import { REMOVING, limited } from '../src/runtime.mjs';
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
import { matches, change } from './settings.mjs';
import { productBuildHash, productConfigHash } from './identity.mjs';
import { hostProcessRunning, hostProcessIn } from '../integrations/processes.mjs';
import { launcherIdentity } from '../integrations/shell.mjs';
export { hostProcessRunning, hostProcessIn };

const SOURCE = resolve(fileURLToPath(new URL('..', import.meta.url)));
function optionsKey(o) {
  const { executable: _executable, dryRun: _dryRun, ...settings } = o;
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
function active(install, options, prune = false) {
  return foreignClaims(install, { prune }) || inspectRecords(install, options).some(r => r.verdict !== 'gone');
}
// Writer locks of an installation (and the shared installer lock) whose owners exited leave Hurry Up 'busy'.
function lockDirectories(install, state) {
  const runtime = join(install, 'runtime');
  return [
    join(state, 'installer-lock'),
    join(install, 'load-lock'),
    join(runtime, 'turns'),
    join(runtime, 'bindings'),
    join(runtime, 'observation-lock'),
    join(runtime, 'control-results')
  ];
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
    const path = join(base, other, 'receipt.json'),
      raw = read(path);
    if (!raw) continue;
    let receipt;
    try {
      receipt = JSON.parse(raw);
    } catch {
      continue;
    }
    if (receipt.id === other && receipt.version === 1) yield { receipt, path };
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
// `removing` names owned files the same operation removes first (an update).
function adoptRegistrations(edits, state, removing = new Set(), current = read) {
  const owned = [],
    shared = [],
    skillUpdates = [];
  for (const edit of edits) {
    if (edit.launcher && current(edit.file) === edit.content) {
      // Unlike skills, only share a launcher we installed and still own.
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
      const server = sharedServer(state, edit, current(edit.file));
      if (server) {
        shared.push(server);
        continue;
      }
    }
    const found = edit.skill && !removing.has(edit.file) ? skillText(edit.file) : null;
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
    mcp: false,
    hostVersion: d.version,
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
  const receipt = JSON.parse(raw);
  check(receipt.version === 1 && receipt.id === key.id, 'integrity', 'The installation receipt cannot be validated.');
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
  result.active = found.some(r => r.verdict !== 'gone');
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
    .map(directory => ({ path: directory, ...lockState(directory, records.machine?.() ?? null) }))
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
  if (!checkPayload(receipt)) result.conflicts.push({ reason: 'installed payload changed' });
  if (receipt.productBuildHash) {
    try {
      const installedConfig = JSON.parse(read(join(install, 'installation.json')));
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
  if (o.host === 'codex' && result.registered && !result.loaded) {
    const profile = o.scope === 'global' ? key.root : locations({ host: 'codex', scope: 'global' }, env).root;
    result.actions.unshift(`Run CODEX_HOME=${quote(profile)} codex, approve Hurry Up in /hooks, then start a fresh session.`);
  }
  if (result.mcp && o.host === 'claude') result.actions.push('Approve the Hurry Up MCP server when prompted.');
  result.diagnostics = diagnostics(install);
  if (result.diagnostics.observations === 'failing')
    result.actions.push(
      `Diagnostic observations could not be written (${result.diagnostics.lastFailure?.code ?? 'unreadable record'}). Limits are still enforced; check free disk space and the permissions of ${join(install, 'runtime')}.`
    );
  const count = verdict => found.filter(r => r.verdict === verdict).length,
    command = `hurry-up recover --host ${o.host} --scope ${o.scope} --yes`;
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
    result.actions.push('An interrupted transaction needs recovery. Repeat the original install or uninstall command with --yes.');
  return result;
}
// An update removes the old registration and then installs the new one. Both steps are simulated first, in memory and in
// order, so a conflict in the replacement (a user-owned file where a new owned file would go, a changed setting) is found
// before anything is removed: the working installation is then left exactly as it was.
function preflightReplacement(previous, edits, build, target, state) {
  try {
    const virtual = new Map(),
      current = file => (virtual.has(file) ? virtual.get(file) : read(file));
    const kept = new Set(previous.edits.filter(edit => skillTakenOver(previous, edit)).map(edit => edit.file));
    for (const { edit } of heirs(state, previous.id, previous)) kept.add(edit.file);
    const removeFiles = previous.createdFiles.filter(f => !kept.has(f.path) && hash(read(f.path)) === f.hash).map(f => f.path);
    for (const edit of [...previous.edits].reverse())
      if (!kept.has(edit.file)) virtual.set(edit.file, removeFiles.includes(edit.file) ? null : change(current(edit.file), edit, true));
    const removing = new Set(previous.edits.filter(edit => edit.kind === 'file' && !kept.has(edit.file)).map(edit => edit.file));
    for (const edit of adoptRegistrations(edits, state, removing, current).edits) virtual.set(edit.file, change(current(edit.file), edit));
    for (const entry of build.entries) {
      const staged = read(join(target, entry.name));
      check(staged === null || staged === entry.content, 'integrity', 'A staged immutable payload changed.');
    }
  } catch (error) {
    check(
      false,
      error.code === 'integrity' ? 'integrity' : 'conflict',
      `The updated installation cannot be applied: ${error.message ?? 'a setting conflicts'} The current installation was left unchanged.`
    );
  }
}
export function install(o, { env = process.env, source = SOURCE, checkpoint = () => {}, discovery = discover } = {}) {
  const d = discovery(o.host, o.executable, env);
  requireCapabilities(d, o);
  o = { ...o, mcp: o.mcp === true && !['pi', 'opencode'].includes(o.host) };
  if (!o.mcp) delete o.includeProfileMcp;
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
    directory = join(state, 'installations', key.id),
    build = payload(source),
    target = join(state, 'payloads', build.hash);
  const portableBuild = productBuildHash(source),
    configuration = productConfigHash(o);
  const edits = recipe(o, directory, target, env),
    preview = {
      ...status(o, { env, discovery }),
      paths: [...new Set(edits.map(e => e.file))],
      payloadHash: build.hash,
      dryRun: o.dryRun === true,
      mcp: o.mcp
    };
  // Skills are read from the source during planning; target need not exist yet.
  if (o.dryRun) {
    if (!preview.registered) for (const edit of adoptRegistrations(edits, state).edits) change(read(edit.file), edit);
    return preview;
  }
  const previousReceipt = read(join(directory, 'receipt.json'));
  if (previousReceipt) {
    const previous = JSON.parse(previousReceipt);
    if (
      previous.payloadHash !== build.hash ||
      previous.productBuildHash !== portableBuild ||
      optionsKey(previous.options) !== optionsKey(o)
    ) {
      check(!preview.conflicts.length, 'conflict', 'The old owned registration changed. Resolve its conflict before updating.');
      preflightReplacement(previous, edits, build, target, state);
      uninstall(previous.options, { env, discovery, checkpoint });
      return install(o, { env, source, checkpoint, discovery });
    }
  }
  privateDirectory(state);
  return locked(join(state, 'installer-lock'), () => {
    privateDirectory(directory);
    const receiptPath = join(directory, 'receipt.json'),
      journalPath = join(directory, 'journal.json');
    const previous = read(receiptPath);
    if (previous) {
      const r = JSON.parse(previous);
      check(
        r.payloadHash === build.hash && r.productBuildHash === portableBuild && optionsKey(r.options) === optionsKey(o),
        'update',
        'Uninstall the unchanged old registration before installing this changed build or configuration. Active request records are retained.'
      );
      check(
        preview.registered,
        'conflict',
        'The owned installation changed. Repair the reported conflict without overwriting unrelated settings.'
      );
      const interrupted = read(journalPath);
      if (interrupted) {
        const journal = JSON.parse(interrupted);
        check(
          journal.kind === 'install' &&
            journal.payloadHash === build.hash &&
            journal.productBuildHash === portableBuild &&
            optionsKey(journal.options) === optionsKey(o),
          'conflict',
          'Finish the interrupted removal before installing.'
        );
        unlinkSync(journalPath);
      }
      return status(o, { env, discovery });
    }
    let journal;
    const saved = read(journalPath);
    if (saved) {
      journal = JSON.parse(saved);
      check(
        journal.kind === 'install' &&
          journal.payloadHash === build.hash &&
          journal.productBuildHash === portableBuild &&
          optionsKey(journal.options) === optionsKey(o),
        'conflict',
        'An interrupted transaction belongs to a different installation request. Repeat its original command.'
      );
    } else {
      const virtual = new Map(),
        adopted = adoptRegistrations(edits, state);
      for (const edit of adopted.edits) {
        const before = virtual.has(edit.file) ? virtual.get(edit.file) : read(edit.file);
        virtual.set(edit.file, change(before, edit));
      }
      journal = {
        version: 1,
        kind: 'install',
        id: key.id,
        payloadHash: build.hash,
        productBuildHash: portableBuild,
        options: o,
        edits: adopted.edits,
        shared: adopted.shared,
        skillUpdates: adopted.skillUpdates,
        completed: [],
        createdDirectories: [],
        createdFiles: [...virtual.keys()].filter(p => read(p) === null)
      };
      write(journalPath, canonical(journal));
      checkpoint('journal');
    }
    privateDirectory(target);
    for (const entry of build.entries) {
      const path = join(target, entry.name),
        current = read(path);
      check(current === null || current === entry.content, 'integrity', 'A staged immutable payload changed.');
      if (current === null) {
        ensureParents(path, journal.createdDirectories);
        write(path, entry.content, null);
      }
    }
    // Pin the shared launcher before enabling hooks. Journal replay keeps the same inode.
    const launcher = edits.find(e => e.launcher);
    const priorLauncher = read(launcher.file);
    if (priorLauncher === null && journal.edits.some(e => e.launcher)) {
      ensureParents(launcher.file, journal.createdDirectories);
      write(launcher.file, launcher.content, null);
      write(journalPath, canonical(journal));
    } else check(priorLauncher === launcher.content, 'conflict', 'The session launcher changed during installation.');
    const integration = {
      version: 1,
      installationId: key.id,
      // An older payload cannot read server-scoped routes, even if all its hooks match.
      t3Routing: 1,
      host: o.host,
      scope: key.scope,
      ...(key.project ? { projectDir: key.project } : {}),
      hostVersion: d.version,
      payloadHash: build.hash,
      productBuildHash: portableBuild,
      productConfigHash: configuration,
      directory,
      runtimeDirectory: join(directory, 'runtime'),
      launcherIdentity: [launcherIdentity(join(source, 'bin', 'hurry-up.mjs')), launcherIdentity(launcher.file)],
      activation: o.activation,
      mcp: o.mcp,
      config: config(o.runtimeConfig),
      capabilities: d.contract.capabilities,
      ...(o.pricingMap ? { pricingMap: o.pricingMap } : {}),
      ...(o.priceAs ? { priceAs: o.priceAs } : {})
    };
    const configPath = join(directory, 'installation.json');
    // A reinstall with different options may reuse the payload. Require a fresh host load.
    const loaded = join(directory, 'loaded.json');
    if (read(loaded) !== null) unlinkSync(loaded);
    write(configPath, canonical(integration));
    checkpoint('payload');
    for (const update of journal.skillUpdates ?? []) refreshSkill(state, update);
    for (const [index, edit] of journal.edits.entries()) {
      const before = read(edit.file);
      if (!matches(before, edit)) {
        const after = change(before, edit);
        ensureParents(edit.file, journal.createdDirectories);
        write(edit.file, after, before);
      }
      if (!journal.completed.includes(index)) journal.completed.push(index);
      write(journalPath, canonical(journal));
      checkpoint(`registration:${index}`);
    }
    const receipt = {
      version: 1,
      ...key,
      hostVersion: d.version,
      payload: target,
      payloadHash: build.hash,
      productBuildHash: portableBuild,
      productConfigHash: configuration,
      installationConfigHash: hash(integration),
      payloadFiles: build.entries.map(e => ({ name: e.name, hash: hash(e.content) })),
      options: o,
      edits: journal.edits,
      createdDirectories: journal.createdDirectories,
      createdFiles: journal.createdFiles.map(path => ({
        path,
        hash: hash(read(path)),
        ...(journal.edits.some(e => (e.skill || e.launcher) && e.file === path) ? { identity: fileIdentity(path) } : {})
      })),
      shared: journal.shared ?? []
    };
    write(receiptPath, canonical(receipt));
    checkpoint('receipt');
    unlinkSync(journalPath);
    // Installed again after a removal: requests are enforced again.
    try {
      unlinkSync(join(directory, 'runtime', 'turns', REMOVING));
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    return status(o, { env, discovery });
  });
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
  const busy = `This installation still owns active or unsettled requests. Finish them before uninstalling; \`hurry-up status --host ${o.host} --scope ${o.scope}\` lists them, and \`hurry-up recover\` closes the ones whose sessions are gone.`;
  check(!active(directory, { host: o.host, executable: o.executable }), 'active', busy);
  if (o.dryRun) return { ...current, dryRun: true };
  checkpoint('checked');
  return locked(join(state, 'installer-lock'), () => {
    // A request can start between the check above and the removal. Under the request-record lock (the one admission writes
    // under), nothing may be active and the removal is marked: from then on a new request reads as if Hurry Up were not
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
  for (const directory of lockDirectories(install, state)) {
    const found = lockState(directory, options.machine?.() ?? null);
    if (found.state === 'stale') {
      if (!o.dryRun) recoverLock(directory, options.machine?.() ?? null);
      locks.push(directory);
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
    locked(turns, () => {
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
      if (value.awaiting) {
        value.awaiting = false;
        value.closed = { reason: 'recovered', at: Date.now() };
        for (const effect of Object.values(value.effects ?? {}))
          if (['pending', 'unconfirmed'].includes(effect.status)) effect.status = 'superseded';
      }
      value.recovered = {
        at: Date.now(),
        verdict: current.verdict,
        reason: current.reason,
        participants: people.length,
        inflight: inflight.length
      };
      write(current.path, canonical({ checksum: hash(value), value }), raw);
      closed.push({ record: current.record, verdict: current.verdict, reason: current.reason });
    });
  }
  if (!o.dryRun && existsSync(join(install, 'runtime', 'foreign-claims.json')))
    locked(turns, () => foreignClaims(install, { prune: true }));
  return { ...status(o, { env, discovery, records }), recovered: { records: closed, locks, kept }, dryRun: o.dryRun === true };
}
