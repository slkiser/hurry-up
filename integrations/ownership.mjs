import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { join, dirname, basename, isAbsolute, resolve } from 'node:path';
import { canonicalPath } from '../src/config.mjs';
import { check, hash, canonical } from '../src/value.mjs';
import { locked, privateDirectory, safePath, read, write, Store } from '../src/store.mjs';
import { REMOVING } from '../src/runtime.mjs';

export const installationId = id => typeof id === 'string' && /^[0-9a-f]{24}$/.test(id);
export function ownerTurns(directory, { owner, root }) {
  check(installationId(owner) && root.installation === owner, 'owner', 'Invalid Hurry Up request owner. Stop additional work.');
  return safePath(join(dirname(directory), owner, 'runtime', 'turns'), true);
}

// Older hooks hashed Node's non-native spelling. Copy missing snapshots once, leaving old pointers
// readable. The canonical writer lock protects newer claims and makes an interrupted copy resumable.
export function importLegacyRoutes(directory, stateDir) {
  let spelling;
  try {
    spelling = realpathSync(stateDir);
  } catch {
    spelling = resolve(stateDir);
  }
  const id = hash(spelling),
    legacy = join(dirname(directory), id),
    done = join(directory, 'imported-' + id);
  if (directory === legacy || !existsSync(legacy) || existsSync(done)) return;
  check(hash(canonicalPath(spelling)) === basename(directory), 'claims', 'The T3 server path changed during routing.');
  locked(directory, () => {
    if (existsSync(done)) return;
    for (const file of readdirSync(privateDirectory(legacy))) {
      if (!/^[0-9a-f]{64}\.json$/.test(file)) continue;
      const target = join(directory, file);
      if (!existsSync(target)) write(target, read(join(legacy, file)), null);
    }
    write(done, '1', null);
  });
}

export const PENDING_MS = 120_000;
export const reservationTTL = p => (p.status === 'uncertain' ? 15_000 : PENDING_MS);
export const pendingKey = cwd => ({ t3Pending: canonicalPath(cwd) });
export const worktreeKey = common => ({ t3Worktree: hash(common) });
export const pendingLive = (list, now) => (Array.isArray(list) ? list : []).filter(p => now - p.at < reservationTTL(p));
export const targets = (note, id) => note.targetInstallationIds?.includes(id) ?? note.targetInstallationId === id;

// Keep only pointers on the receiving installation. If the server cannot be identified
// we re-read the actual outstanding notes, including starts targeting this installation.
const indexKey = key => ({ t3Starts: hash(key) });
export function indexStart(directory, server, key, now, stateDir) {
  check(/^[0-9a-f]{64}$/.test(server), 'claims', 'Invalid Hurry Up routing store.');
  check(typeof stateDir === 'string' && isAbsolute(stateDir), 'claims', 'Invalid Hurry Up server pointer.');
  new Store(join(directory, 'runtime', 'bindings')).transaction(indexKey(key), list => ({
    value: [...pendingLive(list, now).filter(r => r.server !== server), { server, stateDir, at: now }]
  }));
}
export function indexedStarts(c, key, now) {
  return pendingLive(c.bindings.read(indexKey(key)), now).flatMap(({ server, stateDir }) => {
    check(/^[0-9a-f]{64}$/.test(server), 'claims', 'Invalid Hurry Up routing store.');
    // Antigravity profile homes use the registered spelling. Verify it still resolves to the indexed server.
    check(
      typeof stateDir === 'string' && isAbsolute(stateDir) && hash(canonicalPath(stateDir)) === server,
      'claims',
      'Invalid Hurry Up server pointer.'
    );
    const store = new Store(join(dirname(dirname(c.install.directory)), 't3', server));
    return pendingLive(store.read(key), now)
      .filter(p => targets(p, c.install.installationId))
      .map(p => ({ ...p, server, stateDir }));
  });
}

// Check the routing snapshot before the receipt: joining activates the helper before consuming
// its note. A claim covers all outstanding starts for this root, including repeated identical tasks.
function waiting(directory, key, { server, cwd, common }, now) {
  check(/^[0-9a-f]{64}$/.test(server), 'claims', 'Invalid Hurry Up routing store.');
  const store = new Store(join(dirname(dirname(directory)), 't3', server));
  return pendingLive(store.read(common ? worktreeKey(common) : pendingKey(cwd)), now).some(
    p => targets(p, basename(directory)) && hash(p.parent.root) === key
  );
}

// Only the target turns lock protects this file. Owner records are atomic snapshots: never acquire
// the owner's writer lock here, even when two installations delegate to each other concurrently.
const path = directory => join(directory, 'runtime', 'foreign-claims.json');
export function foreignClaims(directory, { prune = false, add, now = Date.now() } = {}) {
  const file = path(directory),
    raw = read(file);
  if (raw === null && !add) return false;
  const claims = raw === null ? {} : JSON.parse(raw);
  check(claims && typeof claims === 'object' && !Array.isArray(claims), 'claims', 'Unreadable Hurry Up helper claims.');
  let changed = false;
  for (const [key, claim] of Object.entries(claims)) {
    check(key === hash(claim.root), 'claims', 'Invalid Hurry Up helper claim.');
    const routes = claim.routes ?? [];
    claim.routes = routes.filter(route => waiting(directory, key, route, now));
    if (claim.routes.length !== routes.length) changed = true;
    const receipt = new Store(ownerTurns(directory, claim)).read(claim.root);
    const state = receipt?.state ?? receipt?.baseline;
    if (
      receipt &&
      !receipt.closed &&
      (claim.routes.length ||
        receipt.pending ||
        receipt.awaiting ||
        Object.values(state?.people ?? {}).some(p => p.active) ||
        Object.keys(state?.inflight ?? {}).length)
    )
      continue;
    delete claims[key];
    changed = true;
  }
  if (add) {
    const key = hash(add.root);
    const routes = claims[key]?.routes ?? [];
    if (add.route && !routes.some(r => r.server === add.route.server && r.cwd === add.route.cwd && r.common === add.route.common))
      routes.push(add.route);
    claims[key] = { owner: add.owner, root: add.root, at: add.at, routes };
  }
  if (add || (prune && changed)) write(file, canonical(claims), raw);
  return Object.keys(claims).length > 0;
}
export function protectTarget(directory, binding, at, route) {
  const owner = binding.owner ?? binding.root.installation;
  if (owner === basename(directory)) return;
  const turns = join(directory, 'runtime', 'turns');
  locked(turns, () => {
    check(
      !existsSync(join(turns, REMOVING)) && existsSync(join(directory, 'receipt.json')) && !existsSync(join(directory, 'journal.json')),
      'removing',
      'The target Hurry Up installation is being removed.'
    );
    const claim = { owner, root: binding.root, at, route };
    ownerTurns(directory, claim);
    foreignClaims(directory, { add: claim, now: at });
  });
}
