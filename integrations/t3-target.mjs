import { dirname, join, isAbsolute, relative, sep } from 'node:path';
import { existsSync, readdirSync } from 'node:fs';
import { hash } from '../src/value.mjs';
import { canonicalPath } from '../src/config.mjs';
import { read, safePath, sharedFilePath } from '../src/store.mjs';
import { REMOVING } from '../src/runtime.mjs';
import { installationId } from './ownership.mjs';
import { t3Profile } from './registry.mjs';
import { identity, checkPayload } from './registration.mjs';
import { codexTrust, registeredHooks, recordedNode, validGeneration } from './codex-trust.mjs';

export const UNVERIFIED = 'Install or repair Hurry Up on the target profile and approve its hooks before delegating.';
export const SPEND = 'This provider cannot track spend. Use a verified Codex or Claude Code profile for this request.';
const unsupported = 'Choose a local Codex, Claude Code or Antigravity profile with Hurry Up installed.';

// Installation ids bind the literal checkout or Antigravity state path. Only substitute that root:
// keep the profile-specific suffix and let inspectTarget verify the entire original registration.
function targetKey(c, options, state, checkout) {
  const key = identity(options, process.env),
    project = options.scope === 'project',
    base = dirname(c.install.directory);
  if (!project && options.host !== 'antigravity') return key;
  const registered = id => existsSync(join(base, id, 'receipt.json')) || existsSync(join(base, id, 'journal.json'));
  if (registered(key.id)) return key;

  const physical = project ? checkout : canonicalPath(state);
  const suffix = project ? '' : relative(state, key.root);
  const fromRoot = root => identity(project ? { ...options, project: root } : { ...options, hostHome: join(root, suffix) }, process.env);
  const resolved = fromRoot(physical);
  if (resolved.id !== key.id && registered(resolved.id)) return resolved;
  if (!existsSync(resolved.root)) return key;

  // The installer may have used a third spelling. A receipt is only a hint for reconstructing its id.
  let match;
  for (const id of readdirSync(safePath(base))) {
    if (!installationId(id)) continue;
    let receipt;
    try {
      receipt = JSON.parse(read(join(base, id, 'receipt.json')));
    } catch {
      continue;
    }
    if (receipt?.host !== key.host || receipt.scope !== key.scope) continue;
    let root = project ? receipt.project : receipt.root;
    if (typeof root !== 'string' || !isAbsolute(root)) continue;
    if (!project) {
      if (!root.endsWith(sep + suffix)) continue;
      root = root.slice(0, -suffix.length);
    }
    if (canonicalPath(root) !== physical) continue;
    const candidate = fromRoot(root);
    if (candidate.id !== id) continue;
    if (match) throw new Error('Ambiguous Hurry Up installation.');
    match = candidate;
  }
  return match ?? key;
}

function inspectTarget(c, profile, key, cwd) {
  const { host, root, id, scope, project } = key;
  const directory = join(dirname(c.install.directory), id);
  const problem = reason => ({ issue: `${reason} Check the ${scope} ${host} installation in ${root} before delegating.` });
  if (existsSync(join(directory, 'journal.json'))) return problem('Finish the interrupted Hurry Up transaction (pending journal).');
  if (existsSync(join(directory, 'runtime', 'turns', REMOVING)))
    return problem('Hurry Up removal is pending. Finish removal or reinstall.');
  const raw = read(join(directory, 'receipt.json'));
  if (raw === null) return { missing: true, issue: `Install Hurry Up for the ${scope} ${host} profile in ${root} before delegating.` };
  const installation = JSON.parse(read(join(directory, 'installation.json'))),
    receipt = JSON.parse(raw);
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
    !/^[a-f0-9]{64}$/.test(receipt.payloadHash) ||
    receipt.payload !== join(dirname(dirname(directory)), 'payloads', receipt.payloadHash)
  )
    return problem('Repair the damaged or outdated Hurry Up receipt and configuration.');
  if (host === 'codex' && !validGeneration(directory, receipt, installation))
    return problem('Repair the Codex bootstrap, generation pointer or payload.');
  if ((host !== 'codex' || !receipt.bootstrapHash) && !checkPayload(receipt))
    return problem('Repair the missing or changed Hurry Up payload.');
  if (!recordedNode(host, receipt.edits)) return problem('Reinstall with an executable Node interpreter.');
  const hooks = registeredHooks(receipt, directory);
  if (!hooks) return problem('Repair the changed hook registration in the Hurry Up receipt.');
  if (host === 'codex') {
    const trust = codexTrust({ home: profile.shadowHomePath ?? profile.hostHome, executable: profile.executable, project, cwd, hooks });
    if (trust.state === 'disabled') return problem(`Hooks are disabled. Enable hooks in the checkout and in ${trust.command} /hooks.`);
    if (trust.state.startsWith('approval required'))
      return problem(`Codex ${trust.state}. Run ${trust.command} and approve Hurry Up in /hooks.`);
    if (!trust.state.startsWith('approved'))
      return problem(`Codex hooks: ${trust.state}. Check hooks.json and config.toml for ${trust.command}.`);
  } else {
    const settings = JSON.parse(read(hooks[0].file));
    if (settings?.disableAllHooks === true) return problem('Hooks are disabled. Turn off disableAllHooks.');
    if (host === 'claude') {
      const roots = [profile.hostHome];
      if (typeof cwd === 'string' && isAbsolute(cwd)) roots.push(join(cwd, '.claude'));
      for (const folder of roots)
        for (const name of ['settings.json', 'settings.local.json']) {
          const file = join(folder, name);
          if (JSON.parse(read(sharedFilePath(file)))?.disableAllHooks === true)
            return problem(`Hooks are disabled. Turn off disableAllHooks in ${file}.`);
        }
    }
    for (const edit of hooks) {
      const actual = edit.path.reduce((v, k) => v?.[k], settings);
      if (
        edit.kind === 'json-array'
          ? !Array.isArray(actual) || actual.filter(v => hash(v) === hash(edit.value)).length !== 1
          : !actual || hash(actual) !== hash(edit.value)
      )
        return problem(`Repair missing or changed hooks in ${edit.file}.`);
    }
  }
  return { installation };
}

export function targetFor(c, binding, target, cwd, drivers, { verify = false, requireGlobal = false } = {}) {
  const instance = target?.providerInstanceId ?? null,
    kind = target?.driverKind ?? null;
  const here = { instance: binding.t3.instance, installations: [c.install] };
  if (kind !== null && !Object.values(drivers).includes(kind)) return { issue: unsupported };
  const independent = verify || requireGlobal;
  const local =
    !independent &&
    ((instance === null && kind === null) || (instance === here.instance && (kind === null || kind === drivers[c.install.host])));
  if (local && !c.install.t3Routing) return here;
  if (requireGlobal && !(typeof cwd === 'string' && isAbsolute(cwd)))
    return { issue: 'Provide the absolute checkout path to verify worktree hooks.' };
  try {
    const state = c.t3()?.stateDir;
    const settings = state && read(join(canonicalPath(state), 'settings.json'));
    if (!independent && !settings && instance === null && kind === drivers[c.install.host]) return here;
    const instances = JSON.parse(settings ?? 'null')?.providerInstances;
    if (local && !instances?.[here.instance]) return here;
    if (!instances || Array.isArray(instances)) return { issue: 'Check provider profiles in T3 Code settings before delegating.' };
    const enabled = Object.entries(instances).filter(([, v]) => v && v.enabled !== false);
    const requested = local || (requireGlobal && !instance && !kind) ? here.instance : instance;
    const matches = enabled.filter(([id, v]) => (requested !== null ? id === requested : (v.driver ?? v.driverKind) === kind));
    if (matches.length > 1) return { issue: 'More than one profile is enabled. Specify providerInstanceId for the target.' };
    if (matches.length !== 1) return { issue: 'Select an existing enabled provider profile in T3 Code.' };
    const [id, entry] = matches[0],
      driver = entry.driver ?? entry.driverKind;
    const profile = t3Profile(state, id, entry);
    if (!profile || drivers[profile.host] !== driver || (kind !== null && driver !== kind)) return { issue: unsupported };
    const current = !independent && id === here.instance;
    if (current && driver !== drivers[c.install.host]) return { issue: unsupported };
    const scopes = [{ ...profile, scope: 'global' }];
    const checkout = typeof cwd === 'string' && isAbsolute(cwd) ? canonicalPath(cwd) : undefined;
    if (!requireGlobal && checkout) scopes.push({ host: profile.host, scope: 'project', project: cwd });
    const installations = current ? here.installations : [];
    let issue;
    for (const options of scopes) {
      try {
        const key = targetKey(c, options, state, checkout);
        if (current && key.id === c.install.installationId) continue;
        const check = inspectTarget(c, profile, key, checkout);
        if (check.installation) installations.push(check.installation);
        else if (!issue || !check.missing) issue = check.issue;
      } catch {
        issue = `Cannot read the ${options.scope} ${profile.host} installation or hook settings. Check permissions and configuration.`;
      }
    }
    if (!installations.length) return { issue };
    if (
      c.runtimeFor(binding).receipt(binding.root).state?.intent.limits.cost !== undefined &&
      installations.some(i => i.capabilities.usage !== true)
    )
      return { issue: SPEND };
    return { instance: id, installations };
  } catch {
    return { issue: 'Cannot verify the target profile. Check provider settings and home paths in T3 Code.' };
  }
}
