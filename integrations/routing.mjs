import { check, hash } from '../src/value.mjs';
import { locked } from '../src/store.mjs';

// One rename publishes all aliases for a T3 thread. Aliases contain references,
// never their own mutable copy of a provider generation. Pre-upgrade files are
// read only if this registry has no entry for the alias.
const registry = thread => ({ ownership: String(thread) });
const reference = key => hash(key);
export function resolveRoute(store, key) {
  const record = store.read(registry(key.t3));
  const ref = record?.aliases[reference(key)];
  if (ref === undefined) return store.read(key);
  const binding = record.owners[ref];
  check(binding && hash(binding) === ref, 'owner', 'Invalid Hurry Up routing reference.');
  return binding;
}

// A missing registry can predate atomic publication. A partial one cannot
// establish that all of the thread's requests have been accounted for.
export function routeOwners(store, thread) {
  const record = store.read(registry(thread));
  if (record == null) return null;
  const map = value => value && typeof value === 'object' && !Array.isArray(value);
  const invalid = 'Invalid or pending T3 ownership registry.';
  check(map(record) && !Object.hasOwn(record, 'intent') && map(record.owners) && map(record.aliases), 'owner', invalid);
  for (const [ref, owner] of Object.entries(record.owners)) check(map(owner) && map(owner.root) && hash(owner) === ref, 'owner', invalid);
  for (const ref of Object.values(record.aliases)) check(typeof ref === 'string' && Object.hasOwn(record.owners, ref), 'owner', invalid);
  return record;
}
export function registryRoute(record, key) {
  if (!record) return null;
  const ref = record.aliases[reference(key)];
  return ref === undefined ? null : (record.owners[ref] ?? null);
}

function routeKeys(thread, request, binding, claim = false) {
  const key = { t3: String(thread), request: String(request) };
  const aliases = [key];
  if (!claim && binding.t3?.run) {
    const run = { t3: key.t3, run: String(binding.t3.run) };
    aliases.push(run);
    if (binding.t3.instance) aliases.push({ ...run, instance: binding.t3.instance });
  }
  return aliases;
}
const routeLock = (store, thread, fn) => locked(store.directory, fn, 2000, hash(registry(thread)));
export function publishRoute(store, thread, request, binding, claim = false) {
  return routeLock(store, thread, () => writeRoute(store, thread, request, binding, claim));
}
function writeRoute(store, thread, request, binding, claim = false) {
  const aliases = routeKeys(thread, request, binding, claim);
  return store.transaction(registry(thread), old => {
    const value = old ?? { version: 1, generation: 0, owners: {}, aliases: {} };
    if (value.intent) {
      check(hash(value.intent.root) === hash(binding.root) && !claim, 'owner', 'T3 ownership publication is still pending.');
      delete value.intent;
    }
    const ref = hash(binding);
    for (const alias of aliases) {
      const held = value.owners[value.aliases[reference(alias)]] ?? store.read(alias);
      if (!held) continue;
      if (claim) return { value, result: held };
      check(
        hash(held.root) === hash(binding.root) && (held.epoch ?? 0) <= (binding.epoch ?? 0),
        'owner',
        'A newer or different request owns this T3 run.'
      );
    }
    value.generation++;
    value.owners[ref] = binding;
    for (const alias of aliases) value.aliases[reference(alias)] = ref;
    const live = new Set(Object.values(value.aliases));
    for (const owner of Object.keys(value.owners)) if (!live.has(owner)) delete value.owners[owner];
    return { value, result: binding };
  });
}

// A session owns its exact turn history and its latest pointer in one file.
// During admission a durable intent precedes the receipt change. A reader that
// encounters an interrupted intent completes publication iff the receipt proves
// membership. Ordinary lookups never take the admission lock.
const recordOf = prior =>
  prior?.version === 1 ? prior : { version: 1, current: prior, turns: prior ? { [hash(prior.turn)]: prior } : {} };
const sessionLock = (c, key, fn) => locked(c.bindings.directory, fn, 2000, hash(key));
function publish(c, key, binding) {
  if (!binding.parent && binding.t3?.request) writeRoute(c.t3Store, binding.t3.thread, binding.t3.request, binding);
  // Keep the historical turn index readable by existing transcript consumers.
  // The session record takes precedence during recovery and on every lookup.
  c.bindings.transaction(c.key(binding.session, binding.turn), () => ({ value: binding }));
  return c.bindings.transaction(key, prior => {
    const value = recordOf(prior);
    const priorOwner = value.current;
    if (
      priorOwner &&
      (hash(priorOwner.root) !== hash(binding.root) || priorOwner.turn !== binding.turn || priorOwner.epoch !== binding.epoch)
    )
      value.reused = true;
    value.origin = c.commandOrigin();
    value.turns[hash(binding.turn)] = binding;
    value.current = binding;
    delete value.pending;
    delete value.abort;
    return { value, result: binding };
  });
}
// Admission takes the session lock, then the thread lock. No writer takes
// these in reverse order. A competing session can complete a crashed T3
// publication from the receipt alone, without touching the old session.
function committed(c, binding) {
  const receipt = c.runtimeFor(binding).store.read(binding.root);
  if (!receipt || (binding.runId && receipt.runId && receipt.runId !== binding.runId)) return false;
  const state = receipt.state ?? receipt.baseline;
  const member = state?.people[binding.agent];
  if (binding.parent && state && member?.parent !== binding.parent) return false;
  return !state || (member?.epoch ?? 0) === (binding.epoch ?? 0);
}
function authority(c, binding, fn) {
  if (binding.parent || !binding.t3?.request) return fn();
  const { thread } = binding.t3,
    store = c.t3Store;
  return routeLock(store, thread, () => {
    const intent = store.read(registry(thread))?.intent;
    if (intent) {
      if (committed(c, intent)) writeRoute(store, thread, intent.t3.request, execution(c, intent));
      else
        store.transaction(registry(thread), value => {
          delete value.intent;
          return { value };
        });
    }
    return fn(store);
  });
}
function recover(c, key) {
  const value = recordOf(c.bindings.read(key));
  const binding = value.pending;
  if (!binding) return value;
  return authority(c, binding, () => {
    if (committed(c, binding)) publish(c, key, execution(c, binding));
    else {
      delete value.pending;
      c.bindings.transaction(key, () => ({ value }));
    }
    return recordOf(c.bindings.read(key));
  });
}
export function execution(c, binding) {
  const receipt = c.runtimeFor(binding).receipt(binding.root);
  const state = receipt.state ?? receipt.baseline;
  return {
    ...binding,
    runId: receipt.runId,
    epoch: state?.people[binding.agent]?.epoch ?? 0,
    controlGeneration: state?.controlGeneration ?? 0
  };
}
export function nativeBinding(c, session, turn) {
  const key = c.key(session);
  let record = recordOf(c.bindings.read(key));
  if (record.pending) record = sessionLock(c, key, () => recover(c, key));
  const current = record.current;
  const exact = turn === undefined ? null : (record.turns[hash(String(turn))] ?? c.bindings.read(c.key(session, turn)));
  const binding = exact ?? (current?.parent || turn === undefined || current?.turn === String(turn) ? current : null);
  if (!binding) return null;
  // Read a new control generation at ingress, never from a delayed callback.
  if (binding.turn === current?.turn && hash(current.root) === hash(binding.root)) {
    const snapshot = execution(c, binding);
    return { ...snapshot, epoch: binding.epoch ?? snapshot.epoch };
  }
  return binding;
}
export function admit(c, binding, commit) {
  const key = c.key(binding.session);
  return sessionLock(c, key, () => {
    const value = recover(c, key);
    if (value.abort) {
      let gone = false;
      try {
        process.kill(value.abort.pid, 0);
      } catch (error) {
        gone = error.code === 'ESRCH';
      }
      check(gone, 'abort', 'A session cancellation is still in progress. Retry after the previous execution ends.');
      delete value.abort;
    }
    const old = value.turns[hash(binding.turn)] ?? c.bindings.read(c.key(binding.session, binding.turn));
    check(
      !old ||
        (hash(old.root) === hash(binding.root) &&
          old.parent === binding.parent &&
          old.agent === binding.agent &&
          old.captureHash === binding.captureHash &&
          old.t3?.request === binding.t3?.request &&
          old.t3?.thread === binding.t3?.thread),
      'binding',
      'A native session/turn was attached to a different root.'
    );
    // An already-recorded historical turn must not rewind `current` or supersede a newer root.
    if (old && value.current && hash(value.current.root) !== hash(old.root)) return old;
    return authority(c, binding, store => {
      if (store) {
        const { thread, request } = binding.t3;
        const state = c.runtimeFor(binding).store.read(binding.root);
        const participant = (state?.state ?? state?.baseline)?.people[binding.agent];
        if (participant && binding.runId) {
          const expected = commit ? binding.epoch - 1 : binding.epoch;
          check((participant.epoch ?? 0) === expected, 'owner', 'The request has already moved to a newer execution.');
        }
        for (const alias of routeKeys(thread, request, binding)) {
          const prior = resolveRoute(store, alias);
          check(
            !prior || (hash(prior.root) === hash(binding.root) && (prior.epoch ?? 0) <= (binding.epoch ?? 0)),
            'owner',
            'A newer or different request owns this T3 run.'
          );
        }
      }
      // Serialize supersession with admission under sessionLock so parallel prompts
      // on one session can never leave the overwritten root active and orphaned.
      const prior = value.current;
      if (
        !binding.parent &&
        prior &&
        !prior.parent &&
        prior.turn !== binding.turn &&
        hash(prior.root) !== hash(binding.root) &&
        c.openTurn(prior) &&
        !c.replaced(prior)
      ) {
        const current = execution(c, prior);
        const identity = hash(['superseded', prior.turn, binding.turn]);
        c.settleInflightNow(current, identity);
        const ended = c.finish(current, identity, { superseded: true });
        check(!ended.error, ended.error ?? 'finish', 'Hurry Up could not close the previous request before starting a new one.');
      }
      if (store && commit)
        store.transaction(registry(binding.t3.thread), old => {
          const record = old ?? { version: 1, generation: 0, owners: {}, aliases: {} };
          record.intent = binding;
          return { value: record };
        });
      if (commit || store) {
        value.pending = binding;
        c.bindings.transaction(key, () => ({ value }));
        commit?.();
      }
      return publish(c, key, execution(c, binding));
    });
  });
}

// OpenCode accepts only a session id. Pin that session's owner until the
// asynchronous native abort resolves, including across plugin instances.
export function beginSessionAbort(c, root, effect, abort) {
  const key = c.key(effect.agent);
  const acquired = sessionLock(c, key, () => {
    const record = recordOf(c.bindings.read(key));
    const current = record.current;
    if (!current || record.pending || record.abort || hash(current.root) !== hash(root)) return false;
    const owner = execution(c, current);
    if (
      current.epoch !== owner.epoch ||
      owner.epoch !== effect.epoch ||
      owner.controlGeneration !== effect.controlGeneration ||
      !c.active(owner)
    )
      return false;
    record.abort = { pid: process.pid, claim: effect.claim };
    c.bindings.transaction(key, () => ({ value: record }));
    return true;
  });
  if (!acquired) return false;
  // Never await cancellation inside the loop being cancelled.
  void Promise.resolve()
    .then(abort)
    .finally(() =>
      sessionLock(c, key, () => {
        c.bindings.transaction(key, value => {
          if (value?.abort?.claim === effect.claim) delete value.abort;
          return { value };
        });
      })
    )
    .catch(() => {});
  return true;
}
