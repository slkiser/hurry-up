import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, win32, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { check, GuardError } from '../src/value.mjs';

export const executables = Object.freeze({
  codex: 'codex',
  claude: 'claude',
  opencode: 'opencode',
  pi: 'pi',
  grok: 'grok',
  antigravity: 'agy',
  copilot: 'copilot',
  cursor: 'cursor'
});
export const HOSTS = Object.freeze(Object.keys(executables));
export function contract(host) {
  check(HOSTS.includes(host), 'arguments', `Choose ${HOSTS.slice(0, -1).join(', ')}, or ${HOSTS.at(-1)}.`);
  return JSON.parse(readFileSync(new URL(`./contracts/${host}.json`, import.meta.url), 'utf8'));
}
export function versionCommand(executable, env = process.env, platform = process.platform, exists = existsSync, args = ['--version']) {
  if (platform !== 'win32') return { command: executable, args };
  let resolved = executable;
  if (!win32.isAbsolute(resolved)) {
    const paths = (env.PATH ?? env.Path ?? '').split(';').filter(Boolean);
    // npm also writes an extensionless Unix shell companion beside each .cmd shim. Prefer files Windows can run.
    const extensions = win32.extname(executable) ? [''] : ['.exe', '.com', '.cmd', '.bat', ''];
    resolved = paths.flatMap(p => extensions.map(ext => win32.join(p, executable + ext))).find(exists) ?? executable;
  }
  if (!/\.(cmd|bat)$/i.test(resolved)) return { command: resolved, args };
  // cmd shims require cmd.exe; never interpolate an unbounded or shell-active path.
  check(
    win32.isAbsolute(resolved) && !/["%!*?&|<>^\r\n]/.test(resolved),
    'path',
    'Choose a CLI executable whose absolute path has no command-shell metacharacters.'
  );
  // The /c line goes to cmd.exe verbatim: Node would otherwise escape its quotes with backslashes, which cmd.exe does not read,
  // and no .cmd CLI (npm installs claude, codex and pi as .cmd shims) could be found.
  return {
    command: env.ComSpec || env.COMSPEC || 'cmd.exe',
    args: ['/d', '/s', '/c', `""${resolved}" ${args.join(' ')}"`],
    verbatim: true
  };
}
// The first version the pattern names as a whole: a match followed by more version text ("0.2.0-rc.2.1", "1.18.27-beta.1") is
// a different, unchecked version, never the checked one it starts with.
export function versionIn(output, pattern) {
  for (const m of String(output).matchAll(new RegExp(pattern, 'g'))) {
    const after = output.slice(m.index + m[0].length),
      before = output.slice(0, m.index + m[0].indexOf(m[1]));
    if (m[1] && !/^[-.+]?[0-9A-Za-z]/.test(after) && !/[0-9.]$/.test(before)) return m[1];
  }
  return null;
}
const t3Home = env => env.T3CODE_HOME?.trim() || join(env.HOME || env.USERPROFILE || homedir(), '.t3');
export const t3States = env => ['userdata', 'dev'].map(state => join(t3Home(env), state));

// Stable and Nightly can share a state directory. Use provider instance keys (not display names)
// for the isolated Antigravity homes. Never enumerate stale account folders or copy provider secrets.
export function profilePath(value, env = process.env) {
  if (typeof value !== 'string' || !value.trim()) return;
  if (value.startsWith('~/')) return join(env.HOME || env.USERPROFILE || homedir(), value.slice(2));
  if (isAbsolute(value)) return value;
}
export function t3Profile(state, id, instance, env = process.env) {
  const path = value => profilePath(value, env);
  if (!instance || instance.enabled === false) return null;
  const driver = instance.driver ?? instance.driverKind;
  const host = driver === 'claudeAgent' ? 'claude' : driver;
  if (!['claude', 'codex', 'antigravity'].includes(host)) return null;
  const variable = host === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME';
  const environment = instance.environment;
  const override = Array.isArray(environment) ? environment.find(e => e?.name === variable)?.value : environment?.[variable];
  const configured = instance.config?.homePath || override;
  const hostHome =
    host === 'antigravity'
      ? join(state, 'providers', 'antigravity', createHash('sha256').update(id).digest('hex'), 'config')
      : configured
        ? path(configured)
        : join(env.HOME || env.USERPROFILE || homedir(), '.' + host);
  const executable = path(instance.config?.binaryPath);
  const shadowHomePath = host === 'codex' && path(instance.config?.shadowHomePath);
  check(
    hostHome && (host !== 'codex' || !instance.config?.shadowHomePath || shadowHomePath),
    'profile',
    'Invalid T3 profile home. Use an absolute path in T3 Code settings.'
  );
  const name = instance.displayName ?? instance.name ?? id;
  const alias =
    typeof name === 'string' && /^[\p{L}\p{N}_. -]{1,64}$/u.test(name) && !/(?:sk-|token|secret|password|[a-f0-9]{24})/i.test(name)
      ? name
      : null;
  return {
    host,
    hostHome,
    ...(host === 'claude' && !configured ? { userMcp: true } : {}),
    ...(alias ? { alias } : {}),
    ...(shadowHomePath ? { shadowHomePath } : {}),
    ...(executable ? { executable } : {})
  };
}
export function t3Profiles(env = process.env, errors = []) {
  const profiles = [];
  for (const state of t3States(env)) {
    const file = join(state, 'settings.json');
    let instances;
    try {
      const data = JSON.parse(readFileSync(file, 'utf8'));
      instances = data?.providerInstances ?? {};
      check(
        data && typeof data === 'object' && !Array.isArray(data) && typeof instances === 'object' && !Array.isArray(instances),
        'profile',
        'Invalid T3 settings.'
      );
    } catch (error) {
      if (error.code !== 'ENOENT')
        errors.push({
          root: file,
          options: { host: 't3' },
          t3: true,
          error: new GuardError('profile', `Cannot read T3 Code profiles in ${file}. Check the file and its permissions.`)
        });
      continue;
    }
    for (const [id, instance] of Object.entries(instances)) {
      try {
        const profile = t3Profile(state, id, instance, env);
        if (profile) profiles.push(profile);
      } catch (error) {
        errors.push({ root: file, options: { host: 't3' }, t3: true, error });
      }
    }
  }
  return profiles;
}

function managedAntigravity(env) {
  const home = t3Home(env);
  const root = join(home, 'tools', 'antigravity-acp', `${process.platform}-${process.arch}`);
  try {
    const { releaseId } = JSON.parse(readFileSync(join(root, 'active.json'), 'utf8'));
    if (typeof releaseId !== 'string' || !/^[a-zA-Z0-9._-]+$/.test(releaseId) || releaseId === '.' || releaseId === '..') return null;
    return join(root, 'versions', releaseId, process.platform === 'win32' ? 'antigravity.exe' : 'antigravity');
  } catch {
    return null;
  }
}
export function discover(host, executable = executables[host], env = process.env, timeout = 10000) {
  const c = contract(host);
  const runVersion = (bin, args) => {
    const invocation = versionCommand(bin, env, process.platform, existsSync, args);
    return spawnSync(invocation.command, invocation.args, {
      env,
      encoding: 'utf8',
      timeout,
      maxBuffer: 64 * 1024,
      windowsHide: true,
      shell: false,
      windowsVerbatimArguments: invocation.verbatim === true
    });
  };
  let foundExecutable = executable;
  let r = runVersion(executable, ['--version']);
  if (host === 'antigravity' && executable === executables.antigravity && r.status !== 0) {
    let name = 'antigravity',
      alt = runVersion(name, ['--version']);
    if (alt.status !== 0) {
      name = managedAntigravity(env);
      if (name) alt = runVersion(name, ['--version']);
    }
    if (alt.status === 0) {
      foundExecutable = name;
      r = alt;
    }
  }
  // Standalone Cursor Agent CLI installs either a `cursor` shim (`cursor agent --version`) or `cursor-agent` (`--version`).
  if (host === 'cursor' && r.status !== 0) {
    if (!r.error) {
      const agent = runVersion(executable, ['agent', '--version']);
      if (agent.status === 0) r = agent;
    }
    if (r.status !== 0 && executable === executables.cursor) {
      const alt = runVersion('cursor-agent', ['--version']);
      if (alt.status === 0) {
        r = alt;
        foundExecutable = 'cursor-agent';
      }
    }
  }
  const output = (r.stdout ?? '') + (r.stderr ?? '');
  // A version the contract's pattern does not name whole (a prerelease, build metadata, a new scheme) is reported whole, as the
  // CLI prints it: never as the tested version it starts with.
  const version =
    r.status === 0
      ? (versionIn(output, c.versionPattern) ?? /(?<![\w.])\d+\.\d+\.\d+[0-9A-Za-z.+-]*/.exec(output)?.[0].replace(/[.+-]+$/, '') ?? null)
      : null;
  return {
    host,
    executable: foundExecutable,
    version,
    available: r.status === 0,
    checked: c.versions.includes(version),
    platform: process.platform,
    arch: process.arch,
    contract: c
  };
}
export function requireCapabilities(discovery, options) {
  check(
    discovery.available,
    'host-unavailable',
    'The selected CLI executable is unavailable. Install it or select its absolute path with --executable.'
  );
  const c = discovery.contract;
  check(c.scopes.includes(options.scope), 'capability', `This ${c.host} interface does not offer the requested installation scope.`);
  check(c.activation.includes(options.activation), 'capability', `This ${c.host} interface does not offer the requested activation mode.`);
  check(
    c.modes.includes(options.mode),
    'capability',
    `This ${c.host} interface cannot safely provide the requested stop mode. See its checked contract.`
  );
  return c;
}
