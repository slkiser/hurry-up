import { randomUUID } from 'node:crypto';
import { routeOwners, registryRoute } from './routing.mjs';
import { T3_DRIVERS, T3_ISSUES, T3Records, source, object, checked, passing, HOOK_REST_MS } from './t3-evidence.mjs';
import { sameText, AGENT_SENDER, AGENT_TOOL } from './t3-text.mjs';
export { T3_DRIVERS, T3_ISSUES, T3Records, source, T3_KEPT, t3Server, t3Build, t3Housekeeping } from './t3-evidence.mjs';
export { sameText, acpVariants } from './t3-text.mjs';
export { t3ShellWork } from './t3-shell.mjs';
import { targetFor, UNVERIFIED, SPEND } from './t3-target.mjs';
import { authorizeRelay, relayOutcome, directMessage, relayId, shortcut } from './t3-relay.mjs';
import { indexedStarts, indexStart, pendingKey, pendingLive, PENDING_MS, protectTarget, targets, worktreeKey } from './ownership.mjs';
import { readFileSync, statSync, existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { check, hash } from '../src/value.mjs';
import { canonicalPath, gitCommonDirectory } from '../src/config.mjs';
import { reached, tick, values } from '../src/core.mjs';
import { timeLeft } from '../src/store.mjs';
import { canWithdraw, canRevise, limited, recoveryIssue } from '../src/runtime.mjs';
import { revisionCommand, withdrawal } from '../src/intent.mjs';

// How long a turn waits for T3 to record it: a session's first turn, and any later one.
const FIRST_WAIT_MS = 4000,
  LATER_WAIT_MS = 1000;
// A shared start is indexed by folder. An isolated start is indexed by Git common
// directory until T3 publishes a checkout, child node and delegating attempt.
const PENDING_MAX = 16,
  PENDING_TEXT = 256 * 1024;
const endedKey = (thread, binding) => ({ t3Ended: hash([thread, hash(binding.root), binding.t3.instance]) });
function noted(prompt, p, message) {
  const sender = p.parent.t3?.thread;
  const expected = { text: p.text, createdBy: 'agent', creationSource: 'mcp', senderThreadId: sender };
  if (
    message &&
    (source(message) !== 'agent' || (message.senderThreadId !== undefined && message.senderThreadId !== sender) || message.text !== p.text)
  )
    return false;
  return sameText(prompt, expected);
}
const sameParent = (p, root, instance) => hash(p.parent.root) === hash(root) && (p.targetInstance ?? p.instance) === instance;
function waiting(c, cwd) {
  const now = c.runtime.now().wall,
    store = c.t3Store,
    common = gitCommonDirectory(cwd);
  const keys = [pendingKey(cwd), ...(common ? [worktreeKey(common)] : [])];
  return keys.flatMap(key => [
    ...pendingLive(store.read(key), now).filter(
      p => targets(p, c.install.installationId) || (!p.targetInstallationId && store === c.bindings)
    ),
    ...(c.t3()?.unknown ? indexedStarts(c, key, now) : [])
  ]);
}
function globalTarget(c, binding, target, cwd) {
  // verify bypasses the running-profile shortcut. Pin a missing selector to the parent's instance.
  const selected = target?.providerInstanceId || target?.driverKind ? target : { ...target, providerInstanceId: binding.t3.instance };
  // Never accept a driver-only fallback to the running caller when the registry is absent.
  if (!c.t3()?.stateDir || !statSync(join(c.t3().stateDir, 'settings.json'), { throwIfNoEntry: false })?.size)
    return { issue: T3_ISSUES.global };
  const result = targetFor(c, binding, selected, cwd, T3_DRIVERS, { verify: true, requireGlobal: true });
  if (result.issue) return { issue: result.issue === UNVERIFIED ? T3_ISSUES.global : result.issue };
  const installations = result.installations.filter(i => i.scope === 'global');
  return installations.length ? { ...result, installations } : { issue: T3_ISSUES.global };
}
function isolatedTarget(c, binding, target, cwd, evidence) {
  const common = gitCommonDirectory(cwd);
  if (!common || !existsSync(join(cwd, '.git')) || c.t3Store === c.bindings) return { issue: T3_ISSUES.isolated };
  const { records, issue } = checked(c);
  if (!records) return { issue };
  const launch =
    evidence === undefined
      ? records.read(db => {
          const t = binding.t3,
            provider = records.thread(db, [t.native ?? binding.session], T3_DRIVERS[c.install.host]);
          const current = provider?.thread === t.thread && records.running(db, provider);
          if (!current || current.thread.instance !== t.instance) return null;
          const workspace = records.workspace(db, t.thread);
          if (target?.projectId && target.projectId !== workspace?.project) return null;
          if (workspace?.path && gitCommonDirectory(workspace.path) !== common) return null;
          const attempt = records.attempt(db, current.run, t.thread, t.instance);
          return attempt ? { common, attempt, run: current.run.id, cwd: canonicalPath(cwd) } : null;
        })
      : evidence;
  if (!launch) return { issue: T3_ISSUES.lineage };
  return { ...globalTarget(c, binding, target, launch.cwd), launch };
}
const worktreeClaim = (thread, node) => ({ t3Checkout: hash([thread, node]) });
// Recheck hooks in the checkout that will actually receive a follow-up.
function helperTarget(c, binding, helper, cwd) {
  const target = { providerInstanceId: helper.instance },
    workspace = helper.workspace;
  const claim = c.t3Store.read(worktreeClaim(helper.thread, helper.node));
  if (!claim && (!workspace?.path || (helper.sharedPath && canonicalPath(helper.sharedPath) === canonicalPath(workspace.path))))
    return targetFor(c, binding, target, cwd, T3_DRIVERS);
  if (
    !claim ||
    !workspace?.path ||
    claim.cwd !== canonicalPath(workspace.path) ||
    workspace.lineage?.parentThreadId !== binding.t3.thread ||
    workspace.lineage.relationshipToParent !== 'subagent' ||
    workspace.fork?.type !== 'node' ||
    workspace.fork.nodeId !== helper.node ||
    claim.root !== hash(binding.root) ||
    claim.instance !== helper.instance ||
    gitCommonDirectory(claim.cwd) !== claim.common
  )
    return { issue: T3_ISSUES.lineage };
  const resolved = globalTarget(c, binding, target, claim.cwd);
  if (resolved.issue) return resolved;
  return resolved.installations.some(i => i.installationId === claim.installation) ? resolved : { issue: T3_ISSUES.global };
}
function expired(c, parent) {
  const runtime = c.runtimeFor(parent),
    receipt = runtime.receipt(parent.root);
  if (!limited(receipt) || recoveryIssue(receipt)) return true;
  const state = receipt.state;
  tick(state, runtime.now());
  return state.triggered || reached(state.intent.rule, values(state));
}
function expiredReceipt(c, parent, receipt) {
  if (!limited(receipt)) return true;
  const state = receipt.state;
  tick(state, c.runtimeFor(parent).now());
  return state.triggered || reached(state.intent.rule, values(state));
}
// T3's forkedFrom points at the subagent node, itself under the attempt which
// launched the original task. A sibling with identical text cannot consume its note.
function checkoutFor(c, proof, thread, child, parent, first, input) {
  if (proof === null) {
    // A partially published checkout must not be mistaken for a shared child.
    const common = gitCommonDirectory(input.cwd);
    const starts = common && pendingLive(c.t3Store.read(worktreeKey(common)), c.runtime.now().wall);
    if (
      starts?.some(
        p =>
          targets(p, c.install.installationId) &&
          p.launch?.attempt === child.attempt &&
          sameParent(p, parent.root, thread.instance) &&
          p.text === first?.text
      )
    )
      return { block: T3_ISSUES.lineage };
    return {};
  }
  if (!proof || typeof input.cwd !== 'string' || canonicalPath(input.cwd) !== proof.cwd) return { block: T3_ISSUES.lineage };
  const { cwd, original } = proof,
    common = gitCommonDirectory(cwd);
  if (!common || !statSync(join(cwd, '.git')).isFile() || !parent.owner || expired(c, parent)) return { block: T3_ISSUES.lineage };
  const target = globalTarget(c, parent, { providerInstanceId: thread.instance }, cwd);
  if (target.issue || !target.installations.some(i => i.installationId === c.install.installationId))
    return { block: target.issue ?? T3_ISSUES.global };
  const prior = c.t3Store.read(worktreeClaim(thread.thread, original.id));
  if (prior)
    return prior.cwd === cwd &&
      prior.common === common &&
      prior.instance === thread.instance &&
      prior.installation === c.install.installationId &&
      (child.followup || prior.root === hash(parent.root))
      ? { checkout: prior }
      : { block: T3_ISSUES.different };
  // Reserve exactly one launch for the verified child before returning it to the
  // hook. Parallel hook deliveries for this child are safe, sibling claims are not.
  return c.t3Store.transaction(worktreeKey(common), list => {
    const live = pendingLive(list, c.runtime.now().wall);
    const matches = live.filter(
      p =>
        targets(p, c.install.installationId) &&
        (!p.taskId || p.taskId === original.id) &&
        p.launch?.common === common &&
        p.launch.cwd !== cwd &&
        p.launch.run === original.run &&
        p.launch.attempt === original.attempt &&
        p.delegatorInstance === original.delegator &&
        p.parent.t3.thread === child.parent &&
        sameParent(p, parent.root, thread.instance) &&
        source(first) === 'agent' &&
        first.senderThreadId === child.parent &&
        first.text === p.text
    );
    if (matches.length !== 1) return { value: live, result: { block: matches.length ? T3_ISSUES.ambiguous : T3_ISSUES.lineage } };
    const note = matches[0],
      claimedBy = hash([thread.thread, original.id, cwd, c.install.installationId]);
    if (note.claimedBy && note.claimedBy !== claimedBy) return { value: live, result: { block: T3_ISSUES.ambiguous } };
    note.claimedBy = claimedBy;
    return {
      value: live,
      result: {
        checkout: {
          id: note.id,
          node: original.id,
          cwd,
          common,
          installation: c.install.installationId,
          instance: thread.instance,
          root: hash(parent.root)
        }
      }
    };
  });
}
// The refusal of a delegate_task call under a limit that is not noted, or null.
export function t3Delegating(c, binding, tool, args, cwd, plan = {}) {
  const unwrapped = t3Unwrap(tool, args);
  if (!unwrapped || unwrapped.invalid || binding?.parent || !binding?.t3?.instance || !limitedBy(c, binding)) return null;
  const inner = t3Args(unwrapped.raw);
  if (unwrapped.called !== 'delegate_task') {
    const name = unwrapped.called === 't3_pending_request' && inner?.action === 'respond' ? 't3_pending_request_respond' : unwrapped.called;
    if (!TO_HELPER.has(name)) return null;
    // A resumed request may have no live lease from its previous run. Protect the target
    // again without adding a startup note for a thread T3 already knows.
    try {
      const helper = plan.helper ?? ownHelper(c, binding, checked(c).records, inner?.threadId);
      if (!helper || elsewhere(c, name, inner)) return T3_ISSUES.helper;
      const target = plan.target ?? helperTarget(c, binding, helper, cwd);
      if (target.issue) return target.issue;
      for (const installation of target.installations)
        if (installation.installationId !== binding.root.installation) protectTarget(installation.directory, binding, c.runtime.now().wall);
      return null;
    } catch {
      return T3_ISSUES.unnoted;
    }
  }
  const task = inner && typeof inner === 'object' ? inner.task : null,
    role = inner?.role;
  // T3 refuses a task that is not text, or only spaces: no helper starts.
  const trimmed = typeof task === 'string' ? task.trim() : '';
  if (!trimmed) return null;
  if (typeof cwd !== 'string' || !cwd) return T3_ISSUES.workspace;
  if (Buffer.byteLength(trimmed) > PENDING_TEXT) return T3_ISSUES.size;
  // T3 reads an argument given as null as one left out (McpHttpServer decodeAsAdvertised, 0.1.2).
  const text =
    role === undefined || role === null || role === 'general' ? trimmed : `Act as the ${role} sub-agent for this task.\n\n${trimmed}`;
  try {
    if (elsewhere(c, 'delegate_task', inner)) return remoteIssue(c);
    const target =
      plan.target ??
      (inner.isolation === 'worktree'
        ? isolatedTarget(c, binding, inner.target, cwd)
        : targetFor(c, binding, inner.target, cwd, T3_DRIVERS));
    if (target.issue) return target.issue;
    // Publish a pre-upgrade local route before another installation has to look it up.
    if (!binding.owner && c.t3Store !== c.bindings) {
      const held = c.t3Claim(binding.t3.thread, binding.t3.request, binding);
      if (hash(held.root) !== hash(binding.root) || held.t3.instance !== binding.t3.instance) return T3_ISSUES.helper;
      binding = held;
    }
    const now = c.runtime.now().wall,
      store = c.t3Store,
      key = target.launch ? worktreeKey(target.launch.common) : pendingKey(cwd),
      ids = target.installations.map(i => i.installationId);
    const note = {
      id: plan.callId === undefined ? randomUUID() : launchId(binding, plan.callId),
      status: 'pending',
      ...(plan.after !== undefined ? { after: plan.after } : {}),
      ...(target.launch ? { launch: target.launch } : {}),
      text,
      parent: binding,
      instance: target.instance,
      delegatorInstance: binding.t3.instance,
      targetInstance: target.instance,
      targetInstallationId: ids[0],
      ...(ids.length > 1 ? { targetInstallationIds: ids } : {}),
      at: now
    };
    reconcileLaunches(c, binding, key, plan.rows);
    const issue = store.transaction(key, list => {
      const live = pendingLive(list, now);
      const prior = live.find(p => p.id === note.id);
      if (prior) return { value: live, result: prior.text === text && prior.instance === note.instance ? null : T3_ISSUES.ambiguous };
      const mine = live.filter(p => hash(p.parent.root) === hash(binding.root));
      if (mine.length >= PENDING_MAX)
        return {
          value: live,
          result:
            T3_ISSUES.crowded +
            ' The earliest note expires at ' +
            new Date(Math.min(...mine.map(p => p.at)) + PENDING_MS).toISOString() +
            '.'
        };
      if (
        target.launch &&
        live.some(
          p =>
            p.launch?.attempt === target.launch.attempt &&
            p.text === text &&
            p.instance === target.instance &&
            ids.some(id => targets(p, id))
        )
      )
        return { value: live, result: T3_ISSUES.ambiguous };
      return { value: [...live, note], result: null };
    });
    if (issue) return issue;
    // Publish before claiming so even an immediately finished parent is protected. Never
    // hold the routing lock while acquiring a target lock, or two target locks together.
    try {
      for (const installation of target.installations) {
        const server = basename(store.directory);
        if (store !== c.bindings) indexStart(installation.directory, server, key, now, c.t3().stateDir);
        if (installation.installationId !== binding.root.installation)
          protectTarget(installation.directory, binding, now, {
            server,
            ...(target.launch ? { common: target.launch.common } : { cwd: key.t3Pending })
          });
      }
      return null;
    } catch {
      store.transaction(key, list => ({ value: list.filter(p => p.id !== note.id) }));
      return T3_ISSUES.unnoted;
    }
  } catch {
    return T3_ISSUES.unnoted;
  }
}
// Whether the folder of a new session's first prompt has notes waiting (or they cannot be read).
function noting(c, input) {
  if (typeof input.cwd !== 'string' || !input.cwd) return false;
  try {
    return waiting(c, input.cwd).length > 0;
  } catch {
    return true;
  }
}
// A reservation can explain a refusal, never establish membership. Only a
// verified projection may name a parent, even for an exact task/sender match.
function pendingHelper(c, input, message) {
  if (!input.cwd) return null;
  try {
    // A worktree launch cannot be a new prompt in its parent's checkout.
    // A reservation in another checkout is relevant only for that launch.
    const open = waiting(c, input.cwd).filter(
      p => !p.launch || (p.launch.cwd !== canonicalPath(input.cwd) && noted(input.prompt, p, message))
    );
    if (!open.length) return null;
    const matches = open.filter(p => noted(input.prompt, p, message));
    if (new Set(matches.map(p => hash(p.parent.root))).size > 1) return { block: T3_ISSUES.ambiguous };
    if (open.some(p => p.launch)) return { block: T3_ISSUES.lineage };
    return { block: T3_ISSUES.unsure };
  } catch {
    return { block: T3_ISSUES.unsure };
  }
}
// Removes, for helper `binding` running T3 thread `thread`, one note of its request and provider instance that `is` its task;
// none when no such note waits, or when that thread already claimed its one (a claim left without a note removed, by a
// failure between the two or another helper's removal of the same task, lets that note lapse).
function endNote(c, cwd, thread, binding, is) {
  const checkout = binding.t3.checkout,
    key = checkout ? worktreeKey(checkout.common) : pendingKey(cwd);
  const now = c.runtime.now().wall,
    mine = p =>
      (!checkout || p.id === checkout.id) &&
      (!p.taskId || !binding.t3.taskId || p.taskId === binding.t3.taskId) &&
      (!p.targetInstallationId || targets(p, c.install.installationId)) &&
      sameParent(p, binding.root, binding.t3.instance) &&
      is(p);
  if (
    !pendingLive(c.t3Store.read(key), now).some(mine) ||
    (!checkout && !c.t3Store.transaction(endedKey(thread, binding), old => ({ value: true, result: !old })))
  )
    return;
  if (checkout)
    c.t3Store.transaction(worktreeClaim(thread, checkout.node), prior => {
      check(!prior || prior.id === checkout.id, 'claims', T3_ISSUES.ambiguous);
      return { value: checkout };
    });
  c.t3Store.transaction(key, list => {
    const live = pendingLive(list, now),
      at = live.findIndex(mine);
    return { value: at < 0 ? live : live.filter((_, i) => i !== at), result: null };
  });
}
// T3's records showed a new session to be a helper of its parent's request, and it joined (`binding`): a note of that request
// whose text is the helper thread's task (`task`: its first message, which T3 writes as the note's text, whichever native
// session of the thread this is) is done with. A note left behind (this failing) lapses after PENDING_MS.
export function t3Joined(c, input, binding, task) {
  if (typeof input.cwd !== 'string' || !input.cwd || typeof task !== 'string') return;
  try {
    endNote(c, input.cwd, binding.t3.thread, binding, p => p.text === task);
  } catch {
    /* It lapses. */
  }
}
// A helper that joined from a note is checked against T3's records on its later hooks, in one attempt that does not wait for
// a busy database, while a note of its request is waiting: once they show the session is a helper of that request delegated
// on that provider instance, the note whose text is its thread's task (the thread's first message, which may not be the
// session's first prompt) is done with; once they show it is not (a helper of another request, or a thread the user started:
// its first message is the user's), it is not checked again. Records not complete yet are checked on the next hook.
export function t3Reconcile(c, binding) {
  const t3 = binding?.t3;
  if (binding?.parent && t3?.thread && t3.task && t3.cwd && !t3.checkout) {
    try {
      endNote(c, t3.cwd, t3.thread, binding, p => hash(p.text) === t3.task);
    } catch {
      // Retry on the next hook.
    }
    return;
  }
  if (binding?.parent && t3?.checkout) {
    try {
      endNote(c, t3.checkout.cwd, t3.thread, binding, p => p.id === t3.checkout.id);
    } catch {
      /* retry on next hook */
    }
    return;
  }
  if (!binding?.parent || t3?.thread !== null || typeof t3.task !== 'string' || typeof t3.cwd !== 'string') return;
  const key = { t3Checked: hash(binding.session) },
    done = () => c.bindings.transaction(key, () => ({ value: true, result: null }));
  try {
    if (c.bindings.read(key)) return;
    const live = waiting(c, t3.cwd);
    if (!live.some(p => sameParent(p, binding.root, t3.instance))) return done();
    const server = c.t3();
    if (!server?.stateDir || server.unknown) return;
    const records = new T3Records(server.stateDir),
      driver = T3_DRIVERS[c.install.host];
    const found = records.peek(db => {
      if (!records.fits(db, 'delegation')) return null;
      const thread = records.thread(db, [binding.t3?.native ?? binding.session], driver);
      if (!thread) return null;
      const child = records.delegated(db, thread.thread),
        { providerThread, message: first } = records.firstRun(db, thread.thread);
      if (child?.unresolved) return null;
      if (!child) return source(first) === 'user' ? { user: true } : null;
      const provider = thread.providers.find(row => row.id === providerThread);
      if (!provider || !first) return null;
      const request = records.request(db, child.parent, child.ordinal);
      return request
        ? {
            child: thread.thread,
            thread: child.parent,
            request,
            taskRecord: child,
            provider: provider.instance,
            task:
              source(first) === 'agent' && (first.senderThreadId === undefined || first.senderThreadId === child.parent) ? first.text : null
          }
        : null;
    });
    if (!found) return;
    if (found.user) return done();
    const held = delegatingRoot(c, found.taskRecord, found.request);
    if (!held) return;
    if (
      hash(held.root) === hash(binding.root) &&
      found.taskRecord.instance === found.provider &&
      found.provider === t3.instance &&
      found.taskRecord.delegator === held.t3.instance &&
      typeof found.task === 'string'
    )
      endNote(c, t3.cwd, found.child, binding, p => p.text === found.task);
    done();
  } catch {
    /* Tried again on the next hook; the note lapses after PENDING_MS. */
  }
}

/**
 * What a root CLI turn inside T3 is, from T3's records (null outside T3):
 *  { block }                      a delegated task whose parent's request cannot be read: its turn is stopped;
 *  { issue, recorded? }           Hurry Up cannot tell: a request that sets a limit is refused with this text (recorded: T3
 *                                 recorded a new message from the user or an agent, but not as this prompt);
 *  { kind: 'user', text, t3, reply?, from } the user's own message (reply: its T3 id): a new request read from `text`, or
 *                                 the user's answer while Hurry Up waits for one (from: the binding of the thread's request
 *                                 before it, or null when Hurry Up holds none);
 *  { kind: 'continue', t3, from? } T3 continues the session's request (a result, a notice, a resume, or more input to the
 *                                 run); from: that request's binding, where Hurry Up holds the request T3's records name;
 *  { kind: 'helper', parent, t3, task? } a delegated task's first turn in a native session: it joins the request its parent
 *                                 started it in (task: the text of the thread's first message, its task);
 *  { kind: 'agent', t3 }          an agent's message is never an answer. Only a verified relay on an agent turn or
 *                                 continuation can arm an unarmed root.
 */
// A user message's T3 id, which identifies it as an answer however T3 delivers it (in the running turn, or again in a new one).
const replyOf = p => (typeof p?.id === 'string' && p.id && p.id.length <= 256 ? { reply: p.id } : {});
// A steering restart can replace the last run route. Keep the route of the attempt
// that delegated the task, and require it to name the same original receipt.
function delegatingRoot(c, child, request) {
  const held = c.t3Root(child.parent, request);
  if (!held || held.parent || held.t3?.thread !== child.parent || !child.delegator) return null;
  if (held.t3.instance === child.delegator) return held;
  const prior = c.route({ t3: child.parent, run: child.run, instance: child.delegator });
  return prior && hash(prior.root) === hash(held.root) ? prior : null;
}
function helperOf(c, { thread, child, parentRequest: request, first, proof }, input) {
  if (child.instance !== thread.instance) return { block: T3_ISSUES.stale };
  if (first?.senderThreadId !== undefined && first.senderThreadId !== child.parent) return { block: T3_ISSUES.helper };
  const parent = request ? delegatingRoot(c, child, request) : null;
  if (!parent) {
    const held = request && c.t3Root(child.parent, request);
    if (!held) return { block: T3_ISSUES.missing };
    return held.owner && limitedBy(c, held) ? { block: T3_ISSUES.helper } : null;
  }
  const receipt = c.runtimeFor(parent).receipt(parent.root),
    issue = recoveryIssue(receipt);
  if (issue) return { block: issue };
  const limit = limited(receipt);
  if (child.delegator !== child.instance && (!parent.owner || !limit)) return null;
  const { checkout, block } = limit ? checkoutFor(c, proof, thread, child, parent, first, input) : {};
  if (block) return { block };
  return {
    kind: 'helper',
    parent,
    t3: {
      thread: thread.thread,
      instance: thread.instance,
      helperOf: child.parent,
      taskId: child.id,
      ...(input.cwd && !child.followup && source(first) === 'agent' && typeof first.text === 'string'
        ? { task: hash(first.text), cwd: canonicalPath(input.cwd) }
        : {}),
      ...(checkout ? { checkout } : {})
    },
    ...(!child.followup && source(first) === 'agent' && typeof first.text === 'string' ? { task: first.text } : {})
  };
}

// A sender wrapper can be present in the saved text or added only in the
// provider prompt. Check both against the structured sender, never vice versa.
function relayBody(p) {
  if (source(p) !== 'agent' || typeof p.text !== 'string') return null;
  const senderThreadId = p.linkedSender?.threadId ?? p.senderThreadId;
  if (!relayId(senderThreadId) || (p.senderThreadId != null && p.senderThreadId !== senderThreadId)) return null;
  const text = p.text.replaceAll('\r\n', '\n');
  const prefix = AGENT_SENDER.exec(text);
  if (prefix) {
    if (prefix[1] !== senderThreadId || (prefix[2] !== undefined && p.linkedSender?.environmentId !== prefix[2])) return null;
    return { ...p, senderThreadId, text: text.slice(prefix[0].length) };
  }
  return { ...p, senderThreadId, text: text.startsWith(AGENT_TOOL) ? text.slice(AGENT_TOOL.length) : text };
}
function relayInput(c, found, prompt) {
  const {
    thread: { thread },
    child,
    latest
  } = found;
  if (child || !latest || !relayId(thread)) return {};
  const p = latest.message,
    body = relayBody(p);
  if (!body || !directMessage(p) || !relayId(p.id) || body.senderThreadId === thread || !sameText(prompt, body)) return {};
  try {
    if (!found.independent) return {};
    const eligible = { relayOnly: true };
    const request = shortcut(body.text);
    if (!request) return eligible;
    if (p.linkedSender != null) {
      const local = localEnvironment(c),
        remote = p.linkedSender.environmentId;
      if (!local || !relayId(remote) || remote === local || !relayId(p.linkedSender.threadId)) return eligible;
    } else {
      const status = found.delivery ? relayOutcome(c, request, p, latest.pos, found.delivery) : 'unverifiable';
      if (status !== 'authorized') return { ...eligible, relayIssue: status };
    }
    return { ...eligible, relay: request.line };
  } catch {
    return { relayIssue: 'unverifiable' };
  }
}
export async function t3Turn(c, input, participant, options) {
  const turn = await classify(c, input, participant, options);
  if (turn?.t3 && participant !== input.session_id && !turn.t3.native && turn.t3.thread === null) turn.t3.native = input.session_id;
  const current = c.lookup(participant);
  if (current?.parent && current.t3) {
    // Never reinterpret a reused helper's new task as a root, or let a new request
    // inherit a previous helper's transcript and bill it twice.
    if (turn?.block) return turn;
    if (turn?.kind !== 'helper' || hash(current.root) !== hash(turn.parent.root)) return { block: T3_ISSUES.different };
  }
  const held = turn?.parent ?? turn?.from;
  if (
    !held ||
    !held.owner ||
    !turn.t3 ||
    (turn.kind === 'user' &&
      !c.question(held) &&
      !c.answered(held, 't3:' + turn.reply) &&
      !c.revisionTarget(held, turn.text) &&
      !canWithdraw(c.runtimeFor(held).receipt(held.root), turn.text))
  )
    return turn;
  const serving = held.serving ?? held.owner;
  if (serving === c.install.installationId && held.t3.instance === turn.t3.instance) return turn;
  try {
    const receipt = c.runtimeFor(held).receipt(held.root);
    if (limited(receipt) && receipt.state.intent.limits.cost !== undefined && !c.install.capabilities.usage) return { block: SPEND };
    // checkoutFor already verified the global installation for this exact profile.
    if (!turn.t3.checkout) {
      const target = targetFor(c, held, { providerInstanceId: turn.t3.instance }, input.cwd, T3_DRIVERS, { verify: true });
      if (target.issue || !target.installations.some(i => i.installationId === c.install.installationId))
        return { block: target.issue ?? UNVERIFIED };
    }
    protectTarget(c.install.directory, held, c.runtime.now().wall);
    return turn;
  } catch {
    return { block: T3_ISSUES.helper };
  }
}
async function classify(c, input, participant, { wait = ms => new Promise(r => setTimeout(r, ms)), wake = false } = {}) {
  const server = c.t3();
  if (!server) return null;
  const host = c.install.host,
    driver = T3_DRIVERS[host];
  if (!driver) return { issue: T3_ISSUES.host(host) };
  // Without T3's records a new session may still be a helper an agent under a limit just started (pendingHelper).
  const current = c.lookup(participant),
    first = !current,
    unread = (issue = T3_ISSUES.records) => (first && pendingHelper(c, input)) || { issue };
  const receipt = current && !current.parent ? c.runtimeFor(current).receipt(current.root) : null;
  // An agent's first message to a new session may be recorded before the delegation that makes the session a helper: in a
  // folder with notes waiting it waits for that too. A note alone can only cause a refusal.
  const linking = first && noting(c, input),
    unlinked = f => linking && source(f.message) === 'agent' && !f.child;
  if (server.unknown) return unread(T3_ISSUES.server);
  const { records, issue } = checked(c);
  if (!records) return unread(issue);
  let found;
  try {
    // T3 saves the message before the CLI starts the turn (seen 0.2-0.9 s ahead), but which T3 thread a new native session
    // runs only once the CLI has reported its session: a session's first turn waits longer for it.
    const until =
      performance.now() + Math.min(wake ? 0 : first ? FIRST_WAIT_MS : LATER_WAIT_MS, Math.max(0, timeLeft(Infinity) - HOOK_REST_MS));
    const nativeIds = [...new Set([participant, input.session_id])];
    const reopenUntil = Math.min(until, performance.now() + 250);
    for (;;) {
      try {
        found = records.read(db => records.turn(db, nativeIds, driver, input), until);
      } catch (error) {
        // The server may be publishing its database for the first time.
        if (!linking || (error.errcode & 255) !== 14 || performance.now() + 100 > reopenUntil) throw error;
        await wait(100);
        continue;
      }
      if ((found && !unlinked(found)) || performance.now() + 100 > until || timeLeft(HOOK_REST_MS + 100) < HOOK_REST_MS + 100) break;
      await wait(100);
    }
  } catch (error) {
    if (error.code === 'shape') return unread(T3_ISSUES.shape);
    if (error.code === 'incomplete') return receipt && limited(receipt) ? { issue: T3_ISSUES.incomplete } : { block: T3_ISSUES.incomplete };
    if (error.code === 'predecessor') return { block: error.message };
    if (error.code === 'deadline') return { block: T3_ISSUES.busy };
    return unread(passing(error, records.path) ? T3_ISSUES.busy : T3_ISSUES.records);
  }
  if (!found) return unread();
  if (input.workspacePaths?.length > 1) {
    if (found.workspace?.path) {
      const cwd = input.workspacePaths.find(
        path => typeof path === 'string' && canonicalPath(path) === canonicalPath(found.workspace.path)
      );
      if (!cwd) return { block: T3_ISSUES.lineage };
      input.cwd = cwd;
    } else if (!found.workspace && input.workspacePaths.some(cwd => noting(c, { cwd }))) return { block: T3_ISSUES.unsure };
  }
  const { thread, run, message, child, kind } = found,
    t3 = {
      thread: thread.thread,
      run: run.id,
      request: found.request,
      instance: thread.instance,
      ...(thread.native !== participant ? { native: thread.native } : {})
    };
  // A turn of a run Hurry Up already holds is more input to it (what the user types while it runs, a redelivery). While Hurry
  // Up waits for the user's answer, what the user typed into the run (other than the message last read) is that answer.
  // A revision needs the latest direct human message, never an earlier match
  // in the run's history, a schedule, or a wrapper supplied by another agent.
  if (child?.unresolved) return { block: T3_ISSUES.missing };
  if (child) {
    if (kind === 'agent' && message.senderThreadId !== child.parent) return { block: T3_ISSUES.helper };
    try {
      const helper = helperOf(c, found, input);
      if (helper) return helper;
      if (linking || current?.parent || kind !== 'agent') return { block: T3_ISSUES.missing };
    } catch {
      return { block: T3_ISSUES.helper };
    }
  }
  const last = found.latest?.message;
  const answerFor = holder =>
    source(last) === 'user' &&
    directMessage(last) &&
    replyOf(last).reply &&
    c.question(holder) &&
    typeof last.text === 'string' &&
    !withdrawal(last.text) &&
    hash(last.text) !== holder.captureHash &&
    sameText(input.prompt, last);
  const isControl = text => revisionCommand(text) || withdrawal(text);
  const direct =
    source(last) === 'user' && directMessage(last) && replyOf(last).reply && isControl(last.text) && sameText(input.prompt, last);
  const control = r => direct && ((revisionCommand(last.text) && canRevise(r)) || canWithdraw(r, last.text));
  const relay = () => relayInput(c, found, input.prompt);
  if (current?.t3?.run === run.id && !receipt?.hostIssue) {
    const typed = (control(receipt) || answerFor(current)) && last;
    const live = { ...current.t3, instance: thread.instance };
    return typed
      ? { kind: 'user', text: typed.text, t3: live, ...replyOf(typed) }
      : { kind: 'continue', t3: live, from: current, ...relay() };
  }
  // T3 restarts a running run in another native session when the user's steer moves it to another provider instance: the run
  // keeps its id and is started again by the steer (and T3 may deliver a run again in a session of its own). That session
  // continues the request the run was last run for; while it waits for the user's answer, a steer other than the message last
  // read is that answer.
  const holder = c.t3Run(thread.thread, run.id);
  if (holder && !holder.parent && holder.t3?.request && !c.runtimeFor(holder).receipt(holder.root).hostIssue) {
    const held = { ...t3, request: holder.t3.request };
    if (control(c.runtimeFor(holder).receipt(holder.root)))
      return { kind: 'user', text: last.text, t3: held, ...replyOf(last), from: holder };
    return answerFor(holder)
      ? { kind: 'user', text: last.text, t3: held, ...replyOf(last), from: holder }
      : { kind: 'continue', t3: held, from: holder, ...relay() };
  }
  // A continuing turn is not read, and T3 may send it differently (a restart sends only its note, or nothing). T3 runs it in a
  // new native session when it cannot resume the one the thread ran in, or in one that ran an earlier request of the thread
  // (back on an earlier provider instance): that session continues the request T3's records name, a root's as Hurry Up holds
  // it for the thread (from: its binding, which names the message last read for it), a helper's as T3's records tell it
  // (helperOf); one Hurry Up does not hold continues the session's own.
  if (kind === 'continue') {
    const held = found.request ? c.t3Root(thread.thread, found.request) : null;
    if (held && !held.parent) return { kind, t3, from: held };
    return { kind, t3 };
  }
  if (unlinked(found)) {
    const helper = pendingHelper(c, input, message);
    if (helper) return helper;
  }
  // ACP can wake an idle parent before the inter-thread message appears
  // in its transcript. Publish only the new run route for the proven prior
  // unlimited root. Never treat the absent prompt as a relay or a user edit.
  if (
    wake &&
    host === 'antigravity' &&
    input.prompt === undefined &&
    kind === 'agent' &&
    !child &&
    !holder &&
    receipt &&
    !receipt.state &&
    !receipt.hostIssue &&
    !receipt.commandIssue &&
    current.t3?.thread === thread.thread &&
    current.t3.instance === thread.instance &&
    found.previous &&
    directMessage(message)
  ) {
    const body = relayBody(message);
    if (body && body.senderThreadId !== thread.thread) {
      const prior = c.t3Root(thread.thread, found.previous);
      if (prior && hash(prior) === hash(current)) return { kind: 'continue', t3: { ...t3, request: current.t3.request }, from: current };
    }
  }
  if (!sameText(input.prompt, message) && !sameText(input.prompt, relayBody(message)))
    return { issue: T3_ISSUES.message, ...(kind ? { recorded: true, t3 } : {}) };
  // The user's answer to Hurry Up's question may come in another native session than the request's, as a continuing turn may:
  // from names the thread's request before this message (receive reads the message as its answer when it waits for one), or
  // is null when Hurry Up holds none (a run on a CLI it does not check), never an earlier request the session ran.
  if (kind === 'user') {
    const held = found.previous ? c.t3Root(thread.thread, found.previous) : null;
    if (isControl(message.text) && (!direct || last.id !== message.id)) {
      const prior = held && !held.parent && c.runtimeFor(held).receipt(held.root);
      const keep = prior && (prior.awaiting || canRevise(prior) || prior.closed?.reason === 'clarification-cap');
      return { kind: 'continue', t3, from: keep ? held : null };
    }
    return { kind, text: message.text, t3, ...replyOf(message), from: held && !held.parent ? held : null };
  }
  if (kind === 'agent') {
    const held = found.previous && c.t3Root(thread.thread, found.previous);
    const verified = found.latest?.message.id === message.id ? relay() : {};
    if (held && !held.parent && (c.question(held) || c.active(held))) return { kind, t3: { ...t3, request: held.t3.request }, from: held };
    return { kind, t3, ...verified };
  }
  return { issue: T3_ISSUES.message };
}

// T3's tools on Claude Code and Codex (mcp__t3-code__<tool>) and Antigravity (t3-code.<tool> or mcp_t3-code_<tool>).
// delegate_task starts a helper that shares the
// limit on the same local server with verified hooks; the others listed start or redirect work no limit covers (a new thread,
// a message or answer to another thread, a scheduled or continued run, an edited, promoted or reordered queued message,
// a pull request watch that wakes this thread later, pull request review guides T3 writes with hooks off): refused while a
// limit is set. The closing tools stop work (an interrupt, a cancelled queued message or a stopped workflow only where it
// starts none, t3Work). With no active limit these lifecycle tools are ordinary T3 work. t3_thread_organize is read by its
// action (ORGANIZE). Every other tool is task work.
const T3_SERVER = '(?:t3-code(?:-direct)?|t3_code(?:_direct)?|t3code)';
const T3_TOOL = new RegExp(`^(?:mcp__${T3_SERVER}__|mcp_${T3_SERVER}_|${T3_SERVER}[.])([a-z0-9_]+)$`);
const T3_LAZY = new RegExp(`^${T3_SERVER}[.]`);
const OUTSIDE = new Set([
  'create_threads',
  't3_thread_launch',
  't3_thread_handoff',
  't3_thread_import',
  't3_thread_send',
  't3_thread_send_attachments',
  't3_thread_fork',
  't3_thread_merge_back',
  't3_worktree_handoff',
  't3_pending_request_respond',
  't3_queue_edit',
  't3_queue_promote_to_steer',
  't3_queue_reorder',
  'schedule_task',
  'update_scheduled_task',
  'run_scheduled_task_now',
  'watch_pull_request',
  'write_pull_request_guides'
]);
const CLOSE = new Set(['task_cancel', 't3_thread_interrupt', 't3_queue_cancel', 'delete_scheduled_task', 't3_workflow_stop']);
const TO_HELPER = new Set(['t3_thread_send', 't3_thread_send_attachments', 't3_pending_request_respond']);
// Since 0.1.7 (4080) one tool takes an action where 0.1.2 had a tool for each: t3_queue, t3_pending_request and
// t3_thread_transfer. A call is read as the earlier tool of its action, the name T3's own tool labels give it
// (T3_MCP_TOOL_ACTIONS); an action T3 does not list (which it refuses) is read as work outside the limit.
const ACTIONS = {
  t3_queue: {
    list: 't3_queue_list',
    read: 't3_queue_read',
    edit: 't3_queue_edit',
    cancel: 't3_queue_cancel',
    reorder: 't3_queue_reorder',
    promote_to_steer: 't3_queue_promote_to_steer'
  },
  t3_pending_request: { list: 't3_pending_request_list', read: 't3_pending_request_read', respond: 't3_pending_request_respond' },
  t3_thread_transfer: { fork: 't3_thread_fork', merge_back: 't3_thread_merge_back', status: 't3_thread_transfers' }
};
export const t3ToolName = tool => T3_TOOL.exec(String(tool ?? ''))?.[1] ?? null;
// T3 0.1.16 registers a deferred-tool proxy (`tool_call({ name, arguments })`) on its MCP server whose `tools/call` handler
// executes even when unlisted. Unwrap it before checking policy or noting a helper; fail closed on malformed or nested calls.
function t3Unwrap(tool, raw) {
  const called = t3ToolName(tool);
  if (!called) return T3_LAZY.test(tool) ? { invalid: true } : null;
  if (called !== 'tool_call') return { called, raw };
  if (!object(raw) || Array.isArray(raw)) return { invalid: true };
  const inner = typeof raw.name === 'string' ? raw.name.trim() : '',
    args = raw.arguments,
    validArgs = args === undefined || (object(args) && !Array.isArray(args));
  if (!inner || inner === 'tool_call' || inner === 'tool_search' || !validArgs) return { invalid: true };
  return { called: inner, raw: args ?? {} };
}
// T3 reads every id a tool is given trimmed (contracts makeEntityId: a TrimmedNonEmptyString, ProviderInstanceId and
// ProviderDriverKind too; 0.1.0 and later), and an optional argument given as null as left out (McpHttpServer
// decodeAsAdvertised), so a padded id names the thread, run or machine T3 acts on. A call's ids are read the same way before
// any check of it or query of T3's records. A model selection names its provider instance by instanceId, or by provider
// when instanceId is left out (contracts ModelSelection).
const ID_KEYS = [
  'threadId',
  'targetThreadId',
  'runId',
  'queuedRunId',
  'beforeRunId',
  'targetRunId',
  'requestId',
  'subagentId',
  'taskId',
  'scheduledTaskId',
  'environmentId'
];
const ids = (value, keys) => {
  const out = { ...value };
  for (const key of keys)
    if (out[key] === null) delete out[key];
    else if (typeof out[key] === 'string') out[key] = out[key].trim();
  return out;
};
function t3Args(args) {
  if (!object(args) || Array.isArray(args)) return args;
  const out = ids(args, ID_KEYS);
  for (const key of ['target', 'modelSelection']) if (out[key] === null) delete out[key];
  if (object(out.target)) out.target = ids(out.target, ['providerInstanceId', 'driverKind', 'environmentId', 'projectId']);
  if (object(out.modelSelection)) {
    const { instanceId, provider } = out.modelSelection,
      named = instanceId !== undefined ? instanceId : typeof provider === 'string' ? provider : undefined;
    out.modelSelection = { ...out.modelSelection, instanceId: typeof named === 'string' ? named.trim() : named };
  }
  return out;
}
// The machine a call acts on (0.1.7): T3 runs it in the linked environment its environmentId names (delegate_task's
// target.environmentId), and here when it names none (null is read as left out) or this server's own id (PeerForwarding
// remoteTarget). This server's id is the one T3 keeps in <state>/environment-id, which it reads once as it starts and never
// rewrites while it exists. Tools that take no environmentId ignore one. elsewhere: an id that is not this server's, or any
// id when this server's cannot be read. A read, or a change to how a thread is listed, does the same on any machine, so only
// the tools below are checked for it.
const ENVIRONMENT_TOOLS = new Set([
  't3_thread_launch',
  'update_scheduled_task',
  'schedule_task',
  'delete_scheduled_task',
  't3_thread_send_attachments',
  'delegate_task',
  't3_thread_send',
  't3_pending_request_respond',
  't3_thread_configure',
  't3_thread_interrupt',
  't3_queue_cancel',
  't3_queue_edit',
  't3_queue_promote_to_steer',
  't3_queue_reorder',
  't3_workflow_stop',
  't3_thread_organize'
]);
const environments = new WeakMap();
function localEnvironment(c) {
  const server = c.t3?.();
  if (!server?.stateDir) return null;
  if (!environments.has(server)) {
    try {
      const id = readFileSync(join(server.stateDir, 'environment-id'), 'utf8').trim();
      if (id) environments.set(server, id);
    } catch {}
  }
  return environments.get(server) ?? null;
}
function elsewhere(c, name, args) {
  if (!ENVIRONMENT_TOOLS.has(name)) return false;
  const named = name === 'delegate_task' ? args?.target?.environmentId : args?.environmentId;
  if (named === undefined || named === null) return false;
  const local = localEnvironment(c);
  return typeof named !== 'string' || local === null || named !== local;
}

// Called only for an admitted, executing pre-tool hook. Sender authority comes
// from the verified human start of this very run, never its current prompt alone.
export function t3Sending(c, binding, tool, raw, callId) {
  const call = t3Unwrap(tool, raw);
  if (!['t3_thread_launch', 't3_thread_send'].includes(call?.called)) return;
  const args = t3Args(call.raw),
    text = args?.message ?? args?.prompt,
    request = shortcut(text);
  if (!request && !revisionCommand(text) && !withdrawal(text) && !limitedBy(c, binding)) return;
  const t3 = binding.t3;
  const helperIssue = 'A helper cannot forward a limit to an independent T3 thread.';
  if (binding.parent || t3?.helperOf) return helperIssue;
  if (!t3?.thread) return;
  try {
    const { records } = checked(c);
    const unavailable = 'T3 relay registration failed (unverifiable). No limit was forwarded.';
    if (!records) return request ? unavailable : undefined;
    const evidence = records.read(db => records.sender(db, t3, binding.session, T3_DRIVERS[c.install.host]));
    if (evidence.helper) return helperIssue;
    if (!relayId(t3.run) || t3.request !== t3.run || binding.keptTurn === binding.turn) return;
    if (!args || args.delegatedFrom != null || elsewhere(c, call.called, args)) return;
    const targetThreadId = call.called === 't3_thread_send' ? args.threadId : null;
    if (!request || (targetThreadId !== null && !relayId(targetThreadId)) || targetThreadId === t3.thread) return;
    const receipt = c.runtimeFor(binding).receipt(binding.root);
    if (
      !receipt.baseline ||
      receipt.relayOnly ||
      receipt.state ||
      receipt.closed ||
      receipt.awaiting ||
      receipt.hostIssue ||
      receipt.commandIssue ||
      recoveryIssue(receipt) ||
      !c.tracking(binding, receipt) ||
      hash(c.lookup(binding.session)) !== hash(binding) ||
      hash(c.t3Run(t3.thread, t3.run)?.root) !== hash(binding.root) ||
      c.replaced(binding)
    )
      return;
    const { after, message } = evidence;
    if (typeof message !== 'string' || hash(message) !== receipt.promptHash) return;
    if (!Number.isSafeInteger(after)) return unavailable;
    const callKey = hash([binding.root, t3.run, binding.turn, callId]);
    const outcome = authorizeRelay(c, callKey, request, { senderThreadId: t3.thread, senderRunId: t3.run, targetThreadId, after });
    if (outcome !== 'authorized')
      return `T3 relay registration failed (${outcome}). No limit was forwarded. Retry after earlier grants expire.`;
  } catch {
    if (request) return 'T3 relay registration failed (unverifiable). No limit was forwarded.';
  }
}
const limitedBy = (c, binding) => {
  try {
    return limited((c.runtimeFor ? c.runtimeFor(binding) : c.runtime).receipt(binding.root));
  } catch {
    return true;
  }
};
// Whether the request T3's running run of this thread belongs to is this binding's: the helper it starts joins that request
// (t3Turn). The run must be this session's own (a late hook of a session T3 has since replaced sees another session's run).
// claim: a run Hurry Up kept under this request without reading T3's record of it (hooks.mjs) is recorded as this request's,
// only before the tool runs and only when no request holds it yet.
function joinIssue(c, binding, records, claim, plan, args, cwd, follow = false) {
  const t3 = binding.t3,
    driver = T3_DRIVERS[c.install.host];
  try {
    const common = !follow && args?.isolation === 'worktree' && gitCommonDirectory(cwd);
    let reconcile = false;
    if (!follow && cwd) {
      try {
        const list = c.t3Store.read(common ? worktreeKey(common) : pendingKey(cwd));
        reconcile = pendingLive(list, c.runtime.now().wall).some(p => p.status !== 'confirmed' && p.parent.runId === binding.runId);
      } catch {
        return T3_ISSUES.unnoted;
      }
    }
    const request = records.read(db => {
      records.require(db, 'delegation');
      const thread = records.thread(db, [binding.t3?.native ?? binding.session], driver),
        now = thread?.thread === t3.thread ? records.running(db, thread) : null;
      if (!now || now.thread.instance !== t3.instance) return null;
      if (follow) plan.helper = ownHelper(c, binding, records, args.threadId);
      else {
        if (args?.isolation === 'worktree') {
          const workspace = records.workspace(db, t3.thread);
          const attempt = records.attempt(db, now.run, t3.thread, t3.instance);
          plan.launch =
            common &&
            attempt &&
            (!args.target?.projectId || args.target.projectId === workspace?.project) &&
            (!workspace?.path || gitCommonDirectory(workspace.path) === common)
              ? { common, attempt, run: now.run.id, cwd: canonicalPath(cwd) }
              : null;
        }
        if (cwd) {
          plan.after = records.launchPosition(db);
          if (reconcile) plan.rows = records.launches(db, t3);
        }
      }
      return records.request(db, t3.thread, now.run.ordinal);
    });
    if (!request) return T3_ISSUES.stale;
    if (follow && !plan.helper) return T3_ISSUES.different;
    const held = c.t3Root(t3.thread, request) ?? (claim ? c.t3Claim(t3.thread, request, binding) : null);
    if (!held) return T3_ISSUES.missing;
    return hash(held.root) === hash(binding.root) ? null : T3_ISSUES.different;
  } catch (error) {
    return error.code === 'shape' ? T3_ISSUES.shape : passing(error, records.path) ? T3_ISSUES.busy : T3_ISSUES.records;
  }
}
// Whether thread `child` is a helper of this binding's request, from T3's records (T3Records helper).
function ownHelper(c, binding, records, child) {
  const t3 = binding.t3;
  try {
    const helper = !binding.parent && t3?.request && records?.helper(t3.thread, child);
    if (
      !helper ||
      !helper.requests.every(request => {
        const held = request && c.t3Root(t3.thread, request);
        return held && !held.parent && hash(held.root) === hash(binding.root);
      })
    )
      return null;
    return helper;
  } catch {
    return null;
  }
}
// Prove the caller still owns the active run and the target belongs to that
// request. A quiet queue or an absence of delegation rows proves neither.
function ownsLifecycle(c, binding, name, args, limited) {
  const t3 = binding?.t3;
  if (!t3?.run || !t3.thread || binding.parent) return false;
  try {
    const { records } = checked(c);
    if (!records || c.replaced(binding)) return false;
    return records.read(db => {
      const owner = c.t3Run(t3.thread, t3.run);
      if (
        !owner ||
        hash(owner.root) !== hash(binding.root) ||
        (owner.epoch ?? 0) !== (binding.epoch ?? 0) ||
        records.activeRun(db, t3.thread) !== t3.run
      )
        return false;
      if (name === 'task_cancel') {
        const task = relayId(args?.taskId) && records.cancellation(db, args.taskId);
        if (!task || task.parent !== t3.thread || !task.request) return false;
        const held = c.t3Root(task.parent, task.request);
        return Boolean(held && hash(held.root) === hash(binding.root) && (!task.child || ownHelper(c, binding, records, task.child)));
      }
      if (name === 'schedule_task' || name === 'update_scheduled_task' || name === 'delete_scheduled_task') {
        const thread = records.thread(db, [t3.native ?? binding.session], T3_DRIVERS[c.install.host]);
        const now = thread?.thread === t3.thread && records.running(db, thread);
        return (
          relayId(args?.scheduledTaskId) &&
          now?.run?.id === t3.run &&
          now.message?.id === now.run.payload.userMessageId &&
          now.message.runId === t3.run &&
          now.message.threadId === t3.thread &&
          now.message.scheduledTaskId === args.scheduledTaskId
        );
      }
      const thread = args?.threadId ?? t3.thread;
      if (!relayId(thread)) return false;
      if (thread !== t3.thread && !ownHelper(c, binding, records, thread)) {
        if (name !== 't3_thread_organize' || args?.action !== 'settle') return false;
        return settleOther(c, binding, records, thread, db) ? 'settle-task' : false;
      }
      if (name === 't3_thread_interrupt' && args?.runId !== undefined && records.activeRun(db, thread) !== args.runId) return false;
      if (name === 't3_workflow_stop') {
        const task = relayId(args?.subagentId) && records.cancellation(db, args.subagentId);
        return task?.parent === thread && task.run === records.activeRun(db, thread);
      }
      if (name.startsWith('t3_queue_')) {
        records.require(db, 'queue');
        const queued = id => relayId(id) && records.queuedTarget(db, thread, id);
        if (!queued(args?.queuedRunId) || (name === 't3_queue_reorder' && args.beforeRunId !== undefined && !queued(args.beforeRunId)))
          return false;
      }
      // An interrupt or queue cancellation can start the next queued run.
      if (limited && (name === 't3_thread_interrupt' || name === 't3_queue_cancel')) {
        if (name === 't3_thread_interrupt') records.require(db, 'queue');
        if (records.queued(db, thread, name === 't3_queue_cancel' ? args.queuedRunId : null)) return false;
      }
      return true;
    });
  } catch {
    return false;
  }
}
// T3 permits settling an unrelated idle top-level thread. This is deliberately
// task work, so limited callers still pass through the ordinary budget check.
// Every fact about T3 is collected from the one records snapshot above.
function settleOther(c, binding, records, thread, db) {
  const t3 = binding?.t3;
  if (!relayId(t3?.thread) || !relayId(t3?.run) || binding.parent) return false;
  const workspace = records.workspace(db, t3.thread, false);
  if (records.delegated(db, t3.thread) || workspace?.delegatedFrom != null) return false;
  if (!records.topLevel(db, thread)) return false;
  const runs = records.settleRuns(db, thread);
  if (records.liveWork(db, thread, runs)) return false;
  const registry = routeOwners(c.t3Store, thread);
  const owners = new Map(Object.values(registry?.owners ?? {}).map(owner => [hash(owner.root), owner]));
  const latest = runs.find(run => !String(run.id).startsWith('idle-compact:')) ?? runs[0];
  let latestRoot,
    continuation,
    unresolved = false;
  // Individual routes can predate the registry, even on a thread with newer owners.
  for (const run of runs) {
    if (!relayId(run.id) || !Number.isSafeInteger(run.ordinal)) return false;
    let owner = registryRoute(registry, { t3: String(thread), run: String(run.id) }) ?? c.t3Run(thread, run.id);
    if (!owner) {
      let request;
      try {
        continuation ??= records.fits(db, 'continuation');
        if (continuation) request = records.request(db, thread, run.ordinal);
      } catch (error) {
        if (!['incomplete', 'predecessor'].includes(error.code)) throw error;
      }
      // A registry may link a pruned continuation to a protected request.
      if (!request) unresolved = true;
      if (request) owner = registryRoute(registry, { t3: String(thread), request: String(request) }) ?? c.t3Root(thread, request);
    }
    if (!owner) owner = c.t3Root(thread, run.id);
    if (!owner) continue;
    if (!object(owner.root) || Array.isArray(owner.root)) return false;
    const key = hash(owner.root);
    if (run === latest) latestRoot = key;
    if (!owners.has(key)) owners.set(key, owner);
  }
  if (unresolved && (registry || owners.size > 0)) return false;
  for (const [key, held] of owners) {
    const receipt = c.runtimeFor(held).receipt(held.root);
    const state = receipt.state;
    if (
      receipt.awaiting ||
      Object.values(state?.people ?? {}).some(person => person?.active) ||
      Object.keys(state?.inflight ?? {}).length ||
      recoveryIssue(receipt) ||
      (latestRoot === key && limited(receipt) && latest.status !== 'completed' && !expiredReceipt(c, held, receipt))
    )
      return false;
  }
  return true;
}
// t3_thread_organize (0.1.2 and later; environmentId since 0.1.7), by action. T3 resumes a thread a provider's usage limit
// stopped once that limit resets (UsageLimitRecoveryWorker, 'Continue where you left off.') unless the thread is archived,
// settled or snoozed past then, and a restarted server continues a run it cut off on the same terms (RestartContinuation).
// resume: lifts or moves that hold, so it may start work in the thread: unarchive, unsettle, unsnooze, pin (which also
// unsettles and unsnoozes it), and snooze (to an earlier time than the thread's own, which Hurry Up does not read). end:
// archive cancels the thread's queued and preparing runs and stops its provider session, and settle (which T3 allows only in
// a thread with nothing running or queued but its own deliveries) cancels those deliveries; a run of a helper that ends
// wakes the thread that delegated it (Orchestrator handleRunUpdate, finalizeAppOwnedSubagent). list: unpin and mark_unread
// change only how the thread is listed (mark_unread clears a snooze only once it has passed).
const ORGANIZE = {
  unarchive: 'resume',
  unsettle: 'resume',
  unsnooze: 'resume',
  pin: 'resume',
  snooze: 'resume',
  archive: 'end',
  settle: 'end',
  unpin: 'list',
  mark_unread: 'list'
};
const REMOTE = 'Delegation must stay on this T3 server. Remove the remote environmentId.';
const remoteIssue = c => (localEnvironment(c) ? REMOTE : T3_ISSUES.environment);
const outsideWork = issue => ({ work: 'delegate', unjoinable: true, ...(issue ? { issue } : {}) });
/**
 * The work a T3 tool call is: { work, unjoinable? }, or null for a tool that is not T3's. Lifecycle ownership and
 * isolation checks apply while a Hurry Up or Persist limit is active. claim is a PreToolUse of a turn kept under its
 * request (joinIssue).
 */
export function t3Work(c, binding, tool, raw, { claim = false, cwd, plan = {} } = {}) {
  const unwrapped = t3Unwrap(tool, raw);
  if (!unwrapped) return null;
  if (unwrapped.invalid) return outsideWork();
  const { called } = unwrapped,
    args = t3Args(unwrapped.raw),
    t3 = binding?.t3;
  const actions = Object.hasOwn(ACTIONS, called) ? ACTIONS[called] : null,
    action = args?.action;
  if (actions && !(typeof action === 'string' && Object.hasOwn(actions, action))) return outsideWork();
  // A force stop can release the same queued work as an interrupt.
  const name = actions ? actions[action] : called === 't3_thread_force_stop' ? 't3_thread_interrupt' : called;
  // Durable workflows (0.1.16) can start agents outside this request. Signals, withdrawn questions and cancel wake runs or run onEnd.
  if (name === 't3_workflow' && ['start', 'resume', 'signal'].includes(action)) return outsideWork();
  // Without a modelSelection (or with null) t3_thread_configure only reads a thread's provider, model and modes (4080 and
  // later; 0.1.2 requires one and refuses the call), on this machine or a linked one: task work, as every read is.
  if (name === 't3_thread_configure' && args?.modelSelection === undefined) return { work: 'task' };
  const remote = elsewhere(c, name, args),
    limit = () => limitedBy(c, binding);
  const owned = () => !remote && ownsLifecycle(c, binding, name, args, limit());
  const refused = () => outsideWork(T3_ISSUES.ownership);
  if (name === 't3_thread_organize') {
    const kind = typeof action === 'string' && Object.hasOwn(ORGANIZE, action) ? ORGANIZE[action] : null;
    if (!kind) return outsideWork();
    if (kind === 'list') return { work: 'task' };
    if (!limit()) return { work: 'task' };
    const ownership = owned();
    if (!ownership) return refused();
    if (ownership === 'settle-task') return { work: 'task' };
    const indefinite =
      action === 'snooze' &&
      args.snoozedUntil == null &&
      Object.keys(args).every(k => ['action', 'snoozedUntil', 'threadId', 'environmentId'].includes(k));
    if (kind === 'end' || indefinite) return { work: 'close' };
    // Moving or lifting a hold can resume work, even in an owned helper.
    return (args.threadId ?? t3.thread) === t3.thread ? { work: 'task' } : outsideWork();
  }
  // No projection identifies this request as owner of a watch, an entire
  // project or linked machine, or a durable workflow cancellation.
  if (
    name === 'unwatch_pull_request' ||
    name === 't3_environment_unlink' ||
    (name === 't3_project_delete' && args?.force === true) ||
    (name === 't3_workflow' && ['cancel', 'withdraw'].includes(action))
  )
    return limit() ? refused() : { work: 'task' };
  if (name === 'update_scheduled_task' || (name === 'schedule_task' && args?.scheduledTaskId != null)) {
    const pause =
      args?.enabled === false &&
      Object.entries(args).every(
        ([key, value]) => ['scheduledTaskId', 'enabled', 'environmentId', 'clientRequestId'].includes(key) || value == null
      );
    if (!limit()) return pause ? { work: 'close' } : { work: 'task' };
    return !pause ? outsideWork() : owned() ? { work: 'close' } : refused();
  }
  if (['t3_queue_edit', 't3_queue_promote_to_steer', 't3_queue_reorder'].includes(name))
    return limit() ? (owned() ? outsideWork() : refused()) : { work: 'task' };
  if (CLOSE.has(name)) return limit() ? (owned() ? { work: 'close' } : refused()) : { work: 'close' };
  if (remote) return outsideWork(name === 'delegate_task' && limit() ? remoteIssue(c) : null);
  const target = args && typeof args === 'object' ? args.target : null;
  if (name === 'delegate_task') {
    if (binding?.parent || !t3?.request || !t3.instance) return outsideWork();
    if (!limit())
      return (!target?.providerInstanceId || target.providerInstanceId === t3.instance) &&
        (!target?.driverKind || target.driverKind === T3_DRIVERS[c.install.host])
        ? { work: 'delegate' }
        : outsideWork();
    const { records } = checked(c);
    if (!records) return outsideWork(checked(c).issue);
    const mismatch = joinIssue(c, binding, records, claim, plan, args, cwd);
    if (mismatch) return outsideWork(mismatch);
    if (args?.isolation === 'worktree') {
      try {
        const result = (plan.target = isolatedTarget(c, binding, target, cwd, plan.launch));
        return result.issue ? outsideWork(result.issue) : { work: 'delegate' };
      } catch {
        return outsideWork(T3_ISSUES.lineage);
      }
    }
    const resolved = (plan.target = targetFor(c, binding, target, cwd, T3_DRIVERS));
    return resolved.issue ? outsideWork(resolved.issue) : { work: 'delegate' };
  }
  // A title T3 regenerates is a model call of its own (ThreadTitleRegenerationService), on the text-generation model: usage no
  // limit counts. Renaming a thread, or linking a pull request, is not.
  if (name === 't3_thread_update' && args?.action === 'regenerate_title') return outsideWork();
  // A thread moved to another provider instance runs its later work there (a delegate_task that names no target, a follow-up
  // to a helper moved there): outside the limit, unless it is this thread kept on its own instance (another model is fine).
  if (name === 't3_thread_configure') {
    const own = args.threadId === undefined || args.threadId === t3?.thread;
    return own && Boolean(t3?.instance) && args.modelSelection?.instanceId === t3.instance ? { work: 'task' } : outsideWork();
  }
  // More work for this request's own helper (a message, or the answer to its question, which T3 asks the parent for) is
  // delegation.
  if (TO_HELPER.has(name) && t3?.request && typeof args?.threadId === 'string' && limit()) {
    const { records } = checked(c);
    if (!records) return outsideWork(T3_ISSUES.different);
    const mismatch = joinIssue(c, binding, records, claim, plan, args, cwd, true);
    const helper = plan.helper;
    if (mismatch) return outsideWork(mismatch);
    try {
      const resolved = (plan.target = helperTarget(c, binding, helper, cwd));
      return resolved.issue ? outsideWork(resolved.issue) : { work: 'delegate' };
    } catch {
      return outsideWork(T3_ISSUES.unnoted);
    }
  }
  return OUTSIDE.has(name) ? outsideWork() : { work: 'task' };
}

// Per-execution tool plan. The verified target never leaves this call and
// review-only previews cannot publish claims or register relay authority.
export function planTool(c, binding, tool, args, cwd, callId, executing = true) {
  const plan = { callId };
  const work = t3Work(c, binding, tool, args, { claim: executing && binding.keptTurn === binding.turn, cwd, plan });
  const admit = () => {
    if (!executing || !work) return null;
    if (work?.issue === T3_ISSUES.ownership) return work.issue;
    if (work.unjoinable) return t3Sending(c, binding, tool, args, callId);
    if (work.work === 'delegate') return t3Delegating(c, binding, tool, args, cwd, plan);
    return null;
  };
  return { work, admit };
}

const launchId = (binding, call) => hash([binding.root, binding.agent, binding.turn, call]);
export function settleLaunch(c, binding, input) {
  const call = t3Unwrap(input.tool_name, input.tool_input);
  if (call?.called !== 'delegate_task' || !input.cwd || !binding.t3) return;
  const common = call.raw?.isolation === 'worktree' && gitCommonDirectory(input.cwd);
  const key = common ? worktreeKey(common) : pendingKey(input.cwd);
  const id = launchId(binding, input.tool_use_id);
  const store = c.t3Store;
  if (!store.read(key)?.some(p => p.id === id)) return;
  const response = input.tool_response;
  let result = response?.structuredContent ?? response?.content?.find?.(v => v.type === 'text')?.text ?? response;
  if (typeof result === 'string') {
    try {
      result = JSON.parse(result);
    } catch {
      /* Plain host diagnostic. */
    }
  }
  const failed = input.hook_event_name === 'PostToolUseFailure' || input.is_error || response?.isError || result?.isError || result?.error;
  const uncertain =
    input.is_interrupt ||
    /timeout|timed out|disconnect|transport|interrupted/i.test(String(input.error ?? result?.error ?? result?.message ?? result ?? ''));
  store.transaction(key, list => {
    const live = pendingLive(list, c.runtime.now().wall);
    const note = live.find(p => p.id === id);
    if (!note || note.status === 'confirmed') return { value: live };
    if (failed && !uncertain) return { value: live.filter(p => p.id !== id) };
    if (relayId(result?.taskId)) {
      note.taskId = result.taskId;
      note.status = 'confirmed';
    } else note.status = 'uncertain';
    return { value: live };
  });
  reconcileLaunches(c, binding, key);
}
function reconcileLaunches(c, binding, key, snapshot) {
  const store = c.t3Store,
    now = c.runtime.now().wall;
  const mine = p =>
    (p.status === 'uncertain' || (snapshot && p.status === 'pending')) &&
    Number.isSafeInteger(p.after) &&
    p.parent.runId === binding.runId &&
    p.parent.t3.run === binding.t3.run;
  if (!pendingLive(store.read(key), now).some(mine)) return;
  try {
    const { records } = checked(c);
    if (!records) return;
    const rows = snapshot ?? records.peek(db => records.launches(db, binding.t3));
    store.transaction(key, list => {
      const live = pendingLive(list, now);
      for (const p of live.filter(mine)) {
        const matches = rows.filter(
          r =>
            r.pos > p.after &&
            r.instance === p.instance &&
            source(r.first) === 'agent' &&
            r.first.senderThreadId === binding.t3.thread &&
            r.first.text === p.text &&
            !live.some(n => n.taskId === r.id)
        );
        if (matches.length === 1 && live.filter(n => mine(n) && n.text === p.text).length === 1) {
          p.taskId = matches[0].id;
          p.status = 'confirmed';
        }
      }
      return { value: live };
    });
  } catch {
    // The uncertain claim has a short expiry and confers no attachment authority.
  }
}
