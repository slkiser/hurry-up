import fs from 'node:fs';
import path from 'node:path';
import { check, closed, external, hash, integer, readJSON } from './util.mjs';

export const HOSTS = ['codex', 'claude', 'opencode', 'pi', 'grok'];
export const TOPOLOGIES = ['single', 'orchestrator'];
export const topologiesFor = host => (host === 'pi' ? ['single'] : TOPOLOGIES);
// Two exercises of one product property, not two product versions: whatever the agent does, Hurry Up applies the limit and
// reminders to it and to any helper (subagent) it starts. 'orchestrator' is the exercise where the agent is asked to use one
// native subagent. Internals (evidence joins, child guard) keep the topology names; people see these labels.
export const TOPOLOGY_LABELS = Object.freeze({ single: 'solo', orchestrator: 'with-subagents' });
export const rowLabel = (host, topology) => `${host}-${TOPOLOGY_LABELS[topology] ?? topology}`;
export const PROTOCOLS = ['responses', 'chat-completions', 'messages'];
export function validateProfile(p, repo) {
  closed(
    p,
    [
      'version',
      'stateDirectory',
      'evidenceDirectory',
      'taskStore',
      'archive',
      'hosts',
      'routes',
      'limits',
      'isolation',
      'cleanup',
      'calibration',
      'priceStore'
    ],
    'profile'
  );
  // Optional directory for prepared models.dev prices (defaults to the task store). Profiles that share one task store but
  // have different routes each need their own, because preparing prices replaces that store's receipt.
  if (p.priceStore !== undefined) {
    check(
      typeof p.priceStore === 'string' && path.isAbsolute(p.priceStore),
      'PROFILE_PATH',
      'priceStore must be an absolute external path.',
      64
    );
    external(p.priceStore, repo);
    check(
      p.priceStore !== p.stateDirectory && p.priceStore !== p.evidenceDirectory,
      'PROFILE_PATH',
      'priceStore must differ from state and evidence.',
      64
    );
  }
  check(p.version === 1, 'PROFILE_VERSION', 'Expected profile version 1.', 64);
  for (const k of ['stateDirectory', 'evidenceDirectory', 'taskStore', 'archive'])
    check(typeof p[k] === 'string' && path.isAbsolute(p[k]), 'PROFILE_PATH', `${k} must be an absolute external path.`, 64);
  for (const k of ['stateDirectory', 'evidenceDirectory', 'taskStore', 'archive']) external(p[k], repo);
  check(
    p.stateDirectory !== p.evidenceDirectory && p.stateDirectory !== p.taskStore,
    'PROFILE_PATH',
    'State, evidence, and trusted task stores must differ.',
    64
  );
  closed(p.hosts, HOSTS, 'hosts');
  for (const h of Object.values(p.hosts)) {
    closed(h, ['executable', 'route', 'expectedVersion', 'effort'], 'host');
    check(
      path.isAbsolute(h.executable) && typeof h.route === 'string' && typeof h.expectedVersion === 'string',
      'HOST_CONFIG',
      'Host needs an absolute executable, route, and expectedVersion.',
      64
    );
    check(h.effort === undefined || /^[a-z0-9-]{1,24}$/.test(h.effort), 'HOST_CONFIG', 'Invalid effort.', 64);
  }
  check(p.routes && typeof p.routes === 'object', 'ROUTES', 'Routes are required.', 64);
  for (const [id, route] of Object.entries(p.routes)) {
    check(/^[a-z][a-z0-9-]{0,40}$/.test(id), 'ROUTE_ID', 'Use a generic route identifier.', 64);
    closed(
      route,
      ['baseURL', 'protocol', 'model', 'resolvedModel', 'modelsDev', 'credential', 'upstreamRetries', 'accountSwitching', 'estimatedUSD'],
      'route'
    );
    const u = new URL(route.baseURL);
    check(
      !u.username &&
        !u.password &&
        !u.search &&
        !u.hash &&
        (u.protocol === 'https:' || (u.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(u.hostname))),
      'ROUTE_URL',
      'Use HTTPS or loopback HTTP without URL credentials, query, or fragment.',
      64
    );
    check(PROTOCOLS.includes(route.protocol), 'PROTOCOL', 'Unsupported protocol. Select a checked HTTP/SSE dialect.', 64);
    for (const key of ['model', 'resolvedModel'])
      check(typeof route[key] === 'string' && /^[\w./:+-]{1,200}$/.test(route[key]), 'MODEL', 'Model identity is required.', 64);
    closed(route.credential, ['env'], 'credential reference');
    check(
      /^[A-Z_][A-Z0-9_]{0,100}$/.test(route.credential.env),
      'CREDENTIAL_REF',
      'Credentials must reference a named environment variable, never a literal or resolver command.',
      64
    );
    closed(route.modelsDev, ['provider', 'model'], 'models.dev mapping');
    for (const key of ['provider', 'model']) {
      const x = route.modelsDev[key];
      check(
        typeof x === 'string' && x.trim().length > 0 && x.length < 200,
        'PRICE_MAPPING',
        'Both models.dev provider and model identities are required.',
        64
      );
    }
    check(
      ['none', 'unknown'].includes(route.upstreamRetries) && ['disabled', 'unknown'].includes(route.accountSwitching),
      'ROUTE_DISCLOSURE',
      'Disclose hidden retry and account-switching uncertainty.',
      64
    );
    check(
      route.estimatedUSD === null || (Number.isFinite(route.estimatedUSD) && route.estimatedUSD >= 0),
      'ESTIMATE',
      'estimatedUSD must be a nonnegative estimate or null.',
      64
    );
  }
  for (const h of Object.values(p.hosts)) check(p.routes[h.route], 'HOST_ROUTE', 'Host route is missing.', 64);
  closed(
    p.limits,
    [
      'requestsPerCell',
      'maxOutputTokens',
      'cellWallMs',
      'matrixWallMs',
      'streamWallMs',
      'maxResponseBytes',
      'maxRequestBytes',
      'children',
      'retries',
      'concurrency'
    ],
    'limits'
  );
  for (const [k, low, high] of [
    ['requestsPerCell', 1, 1000],
    ['maxOutputTokens', 1, 100000],
    ['cellWallMs', 1000, 1500000],
    ['matrixWallMs', 1000, 86400000],
    ['streamWallMs', 1000, 600000],
    ['maxResponseBytes', 1024, 33554432],
    ['maxRequestBytes', 1024, 33554432],
    ['children', 0, 8]
  ])
    integer(p.limits[k], low, high, k);
  check(
    p.limits.concurrency === 1 && p.limits.retries === 0,
    'SERIAL_ONLY',
    'This bench runs serially without automatic cell retries. Enumerate repetitions in a new plan.',
    64
  );
  closed(p.isolation, ['mode', 'acknowledgeUnconfined', 'networkPolicy', 'filesystemPolicy', 'hideTaskStore'], 'isolation');
  // Opt-in: wrap live CLI launches so the trusted task store cannot be read. Everything the CLI needs must live elsewhere.
  check(
    p.isolation.hideTaskStore === undefined || typeof p.isolation.hideTaskStore === 'boolean',
    'ISOLATION',
    'hideTaskStore must be a boolean.',
    64
  );
  if (p.isolation.hideTaskStore) {
    const store = path.resolve(p.taskStore),
      inside = x => {
        const r = path.relative(store, path.resolve(x));
        return r === '' || (!r.startsWith('..') && !path.isAbsolute(r));
      };
    for (const x of [
      p.stateDirectory,
      p.evidenceDirectory,
      p.archive,
      ...Object.values(p.hosts ?? {})
        .map(h => h?.executable)
        .filter(x => typeof x === 'string')
    ])
      check(!inside(x), 'ISOLATION', 'With hideTaskStore, state, evidence, archive and CLI paths must lie outside the task store.', 64);
  }
  check(['environment', 'external-sandbox'].includes(p.isolation.mode), 'ISOLATION', 'Invalid isolation mode.', 64);
  if (p.isolation.mode === 'environment')
    check(
      p.isolation.acknowledgeUnconfined === true,
      'ISOLATION',
      'Environment-only runs require explicit acknowledgeUnconfined. This is not a security sandbox.',
      64
    );
  else
    for (const k of ['networkPolicy', 'filesystemPolicy'])
      check(
        typeof p.isolation[k] === 'string' && p.isolation[k].length >= 12,
        'ISOLATION',
        'Document externally enforced sandbox policies.',
        64
      );
  closed(p.cleanup, ['retainWorkspace'], 'cleanup');
  check(typeof p.cleanup.retainWorkspace === 'boolean', 'CLEANUP', 'Declare workspace retention.', 64);
  if (p.calibration !== undefined) external(p.calibration, repo);
  return p;
}
export function loadProfile(file, repo) {
  external(file, repo);
  const profile = validateProfile(readJSON(file), repo);
  return { profile, file: path.resolve(file), digest: hash(profile) };
}
export function credentialPresence(profile, env = process.env) {
  return Object.fromEntries(Object.entries(profile.routes).map(([id, route]) => [id, Boolean(env[route.credential.env])]));
}
export function credential(route, env = process.env) {
  const value = env[route.credential.env];
  check(
    typeof value === 'string' && value.length > 0 && !/[\r\n]/.test(value),
    'CREDENTIAL_MISSING',
    'Approved credential environment variable is unavailable.',
    2
  );
  return value;
}
export function executableIdentity(executable) {
  const resolved = fs.realpathSync(executable);
  const stat = fs.statSync(resolved);
  check(stat.isFile(), 'EXECUTABLE', 'Executable must be a regular file.', 2);
  const bytes = fs.readFileSync(resolved),
    implementation = [];
  if (stat.size < 65536) {
    const source = bytes.toString('utf8'),
      targets = new Set();
    // A relocated shim keeps a stale absolute target comment; only an existing target identifies code.
    const target = source.match(/^# cmd-shim-target=(.+)$/m)?.[1]?.trim();
    if (target && path.isAbsolute(target) && fs.existsSync(target)) targets.add(target);
    for (const match of source.matchAll(/"(\/[^"\r\n]+)"/g)) if (/\bexec\s/.test(source) && fs.existsSync(match[1])) targets.add(match[1]);
    for (const entry of targets) {
      const actual = fs.realpathSync(entry),
        s = fs.statSync(actual);
      if (!s.isFile()) continue;
      implementation.push({ path: actual, sha256: hash(fs.readFileSync(actual)), size: s.size });
      let parent = path.dirname(actual);
      for (let i = 0; i < 4; i++, parent = path.dirname(parent)) {
        const metadata = path.join(parent, 'package.json');
        if (fs.existsSync(metadata)) {
          implementation.push({ path: metadata, sha256: hash(fs.readFileSync(metadata)) });
          break;
        }
      }
    }
  }
  return { path: executable, resolved, sha256: hash(bytes), size: stat.size, implementation };
}
