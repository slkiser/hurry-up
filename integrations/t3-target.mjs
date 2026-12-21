import { createRequire } from 'node:module';
import { dirname, join, isAbsolute } from 'node:path';
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { hash } from '../src/value.mjs';
import { read, sharedFilePath } from '../src/store.mjs';
import { REMOVING } from '../src/runtime.mjs';
import { t3Profile, profilePath } from './registry.mjs';
import { identity, hookEdits, checkPayload, profilePaths } from './registration.mjs';

export const UNVERIFIED = 'Install or repair Hurry Up on the target profile and approve its hooks before delegating.';
export const SPEND = 'This provider cannot track spend. Use a verified Codex or Claude Code profile for this request.';
const unsupported = 'Choose a local Codex, Claude Code or Antigravity profile with Hurry Up installed.';
const require = createRequire(import.meta.url);

// T3 starts Codex app-server. Like standalone Codex it needs /hooks approval for EACH current
// declaration. hooks/list uses a sorted normalized declaration, platform command, zero-based
// group and handler indexes, and clamps SessionEnd to three seconds. Stable hooks default on.
// Neither a previous loaded.json nor the installer's optional MCP block proves approval.
function codexTrust(home, project, file, cwd) {
  if (!project && sharedFilePath(join(home, 'hooks.json')) !== sharedFilePath(file)) return () => false;
  const { parse } = require(existsSync(new URL('./smol-toml.cjs', import.meta.url)) ? './smol-toml.cjs' : 'smol-toml');
  const config = root => parse(read(sharedFilePath(join(root, 'config.toml'))) ?? '');
  const global = config(home);
  const local = cwd && isAbsolute(cwd) ? config(join(cwd, '.codex')) : {};
  for (const c of [global, local]) {
    const features = c.features;
    if ([features?.hooks, features?.codex_hooks].some(flag => flag !== undefined && flag !== true)) return () => false;
  }
  return (event, index, handler) => {
    const label = event.replace(/[A-Z]/g, (ch, i) => (i ? '_' : '') + ch.toLowerCase());
    const key = (project ? file : join(home, 'hooks.json')) + ':' + label + ':' + index + ':0';
    const state = global.hooks?.state?.[key];
    const command = process.platform === 'win32' ? handler.commandWindows : handler.command;
    const timeout = event === 'SessionEnd' ? 3 : handler.timeout;
    return (
      state &&
      state.enabled !== false &&
      state.trusted_hash === 'sha256:' + hash({ event_name: label, hooks: [{ type: 'command', command, timeout, async: false }] })
    );
  };
}
// Read only the interpreter from the recorded command. Rebuild the complete declarations
// with that interpreter so even a matching edit on disk cannot omit or redirect a required hook.
function recordedNode(host, edits) {
  const handler =
    host === 'antigravity'
      ? edits.find(e => e.path?.[0] === 'hurry-up')?.value.PreInvocation[0]
      : edits.find(e => e.path?.[1] === 'UserPromptSubmit')?.value.hooks[0];
  const node =
    process.platform === 'win32'
      ? /^"([^"]+)" /.exec(handler.commandWindows ?? handler.command)?.[1]
      : /^'((?:[^']|'\\'')*)' /.exec(handler.command)?.[1].replaceAll("'\\''", "'");
  if (!node || !isAbsolute(node) || !statSync(node).isFile()) return null;
  accessSync(node, constants.X_OK);
  return node;
}
function intact(c, profile, key, cwd, env) {
  const { host, root, id, scope, project } = key;
  const directory = join(dirname(c.install.directory), id);
  const configFile = join(directory, 'installation.json');
  if (!existsSync(configFile) || existsSync(join(directory, 'journal.json')) || existsSync(join(directory, 'runtime', 'turns', REMOVING)))
    return null;
  const installation = JSON.parse(read(configFile)),
    receipt = JSON.parse(read(join(directory, 'receipt.json')));
  if (
    installation?.version !== 1 ||
    installation.installationId !== id ||
    installation.host !== host ||
    installation.directory !== directory ||
    installation.scope !== scope ||
    (installation.projectDir ?? null) !== project ||
    installation.runtimeDirectory !== join(directory, 'runtime') ||
    receipt?.version !== 1 ||
    Object.entries(key).some(([k, v]) => receipt[k] !== v) ||
    receipt.installationConfigHash !== hash(installation) ||
    installation.capabilities?.children !== true ||
    receipt.payloadHash !== installation.payloadHash ||
    installation.t3Routing !== 1 ||
    receipt.payload !== join(dirname(dirname(directory)), 'payloads', receipt.payloadHash) ||
    !checkPayload(receipt)
  )
    return null;
  const node = recordedNode(host, receipt.edits);
  if (!node) return null;
  const hooks = hookEdits(host, root, receipt.payload, configFile, node);
  const settings = JSON.parse(read(hooks[0].file));
  if (!settings || settings.disableAllHooks === true) return null;
  const trust =
    host === 'codex' && codexTrust(profile.shadow ?? profilePaths({ ...profile, scope: 'global' }, env).root, project, hooks[0].file, cwd);
  if (host === 'claude') {
    const paths = [join(profilePaths({ ...profile, scope: 'global' }, env).root, 'settings.json')];
    if (typeof cwd === 'string' && isAbsolute(cwd))
      for (const name of ['settings.json', 'settings.local.json']) paths.push(join(cwd, '.claude', name));
    for (const path of paths) {
      if (path !== hooks[0].file && JSON.parse(read(path))?.disableAllHooks === true) return null;
    }
  }
  for (const expected of hooks) {
    const recorded = receipt.edits.filter(e => e.file === expected.file && hash(e.path) === hash(expected.path));
    if (recorded.length !== 1 || hash(recorded[0]) !== hash(expected)) return null;
    const [edit] = recorded;
    const actual = edit.path.reduce((v, k) => v?.[k], settings);
    if (edit.kind === 'json-array') {
      if (!Array.isArray(actual) || actual.filter(v => hash(v) === hash(edit.value)).length !== 1) return null;
      const index = actual.findIndex(v => hash(v) === hash(edit.value));
      if (trust && !trust(edit.path[1], index, edit.value.hooks[0])) return null;
    } else if (!actual || hash(actual) !== hash(edit.value)) return null;
  }
  return installation;
}
export function targetFor(c, binding, target, cwd, drivers, { verify = false } = {}) {
  const instance = target?.providerInstanceId ?? null,
    kind = target?.driverKind ?? null;
  const here = { instance: binding.t3.instance, installations: [c.install] };
  if (kind !== null && !Object.values(drivers).includes(kind)) return { issue: unsupported };
  // A running caller already proves its own scope. Also look for another scope if installed.
  // Receiving hooks must independently verify their scope, even on the same instance.
  const local =
    !verify &&
    ((instance === null && kind === null) || (instance === here.instance && (kind === null || kind === drivers[c.install.host])));
  if (local && !c.install.t3Routing) return here;
  try {
    const state = c.t3()?.stateDir;
    const settings = state && read(join(state, 'settings.json'));
    if (!settings && instance === null && kind === drivers[c.install.host]) return here;
    const instances = JSON.parse(settings)?.providerInstances;
    if (local && !instances?.[here.instance]) return here;
    if (!instances || Array.isArray(instances)) return { issue: UNVERIFIED };
    const enabled = Object.entries(instances).filter(([, v]) => v && v.enabled !== false);
    const requested = local ? here.instance : instance;
    const matches = enabled.filter(([id, v]) => (requested !== null ? id === requested : (v.driver ?? v.driverKind) === kind));
    if (matches.length > 1) return { issue: 'More than one profile is enabled. Specify providerInstanceId for the target.' };
    if (matches.length !== 1) return { issue: UNVERIFIED };
    const [id, entry] = matches[0],
      driver = entry.driver ?? entry.driverKind;
    // These variables describe the calling CLI. Only the target's own overrides apply.
    const { CODEX_HOME: _codex, CLAUDE_CONFIG_DIR: _claude, ...env } = process.env;
    const profile = t3Profile(state, id, entry, env);
    if (!profile || drivers[profile.host] !== driver || (kind !== null && driver !== kind)) return { issue: unsupported };
    const current = !verify && id === here.instance;
    if (current && driver !== drivers[c.install.host]) return { issue: unsupported };
    if (profile.host === 'codex' && entry.config?.shadowHomePath) {
      profile.shadow = profilePath(entry.config.shadowHomePath, env);
      if (!profile.shadow) return { issue: UNVERIFIED };
    }
    const scopes = [{ ...profile, scope: 'global' }];
    if (typeof cwd === 'string' && isAbsolute(cwd)) scopes.push({ host: profile.host, scope: 'project', project: cwd });
    const installations = current ? here.installations : [];
    for (const options of scopes) {
      try {
        const key = identity(options, env);
        if (current && key.id === c.install.installationId) continue;
        const installation = intact(c, profile, key, cwd, env);
        if (installation) installations.push(installation);
      } catch {
        // An unreadable registration cannot verify this scope.
      }
    }
    if (installations.length) {
      if (
        c.runtimeFor(binding).receipt(binding.root).state?.intent.limits.cost !== undefined &&
        installations.some(i => i.capabilities.usage !== true)
      )
        return { issue: SPEND };
      return { instance: id, installations };
    }
  } catch {
    /* A missing, unreadable or changed registration cannot protect paid work. */
  }
  return { issue: UNVERIFIED };
}
