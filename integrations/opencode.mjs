import { beginSessionAbort } from './routing.mjs';
import {
  Controller,
  accountingCopy,
  CLOCK_NAME,
  CLOCK_DESCRIPTION,
  STATUS_NAME,
  STATUS_DESCRIPTION,
  PRODUCT_TOOLS,
  toolWork,
  exclusiveTokens,
  textSize,
  packageVersion,
  explicitRequest
} from './common.mjs';
import { check, hash } from '../src/value.mjs';

import { OPENCODE_PACKAGES, nativeTokens, BLOCKED, reportedTokens, unreported, NO_TOKENS, refuseTool } from './opencode-shared.mjs';
export { OPENCODE_PACKAGES } from './opencode-shared.mjs';
export { createPlugin } from './opencode-v1.mjs';

// How long a model request waits for the usage of the session's previous one (OpenCode publishes events after its hooks
// return) before that request is estimated instead.
const SETTLE_MS = 5000;
const STATUS_INPUT = Object.freeze({ type: 'object', properties: {}, additionalProperties: false });
// OpenCode 2 (checked: 2.0.29): the default export's setup(ctx), run once per project location in OpenCode's server process.
// OpenCode 1.18.27 calls setup too, with a context that has no session, tool or event domain: there it does nothing.
// Hooks: prompt (each user message, root or helper, before it is stored), context (each model request of the conversation,
// including each retry, whose message edits reach that request only), compaction, tool execute.before/after. Usage comes from
// the event stream, which carries every location's events and arrives after the hooks: each context call is followed by one
// session.step.started (a retry repeats the step's assistant message id), then step.ended with the step's own usage once its
// tools have run, or step.failed / retry.scheduled.
export async function setupPlugin(ctx, configFile, options = {}) {
  if (![ctx?.session?.hook, ctx?.tool?.hook, ctx?.tool?.transform, ctx?.event?.subscribe].every(f => typeof f === 'function')) return;
  const c = new Controller(configFile, options);
  c.noteHost(options.hostVersion ?? packageVersion(process.execPath, OPENCODE_PACKAGES));
  // `opencode run --standalone` ends its server process with the run; any helper session still running ends with it.
  c.finishAtExit('opencode-exit');
  const settleMs = options.settleMs ?? SETTLE_MS;
  // seen: sessions whose hooks ran in this location. current: each session's binding at its latest request. used: per session,
  // the bindings its running execution served and when last (an execution's end finishes those not used after it).
  // compactions: per session, the compactions admitted and not yet reported, oldest first. runs: per session, the compaction
  // runs of its running execution (session.compaction.started to its report). held: per session, the latest compaction admitted
  // outside every run and unreported at its execution's end: with 2.1.4's experimental.background_compaction, a background
  // summary, which OpenCode reports only once a later compaction swaps it in (that run admits no compaction of its own).
  const jobs = new Map(),
    seen = new Set(),
    current = new Map(),
    models = new Map(),
    used = new Map(),
    queued = new Map(),
    open = new Map(),
    steps = new Map(),
    compactions = new Map(),
    runs = new Map(),
    held = new Map();
  const serial = (session, fn) => {
    const job = (jobs.get(session) ?? Promise.resolve()).then(fn);
    jobs.set(
      session,
      job.catch(() => {})
    );
    return job;
  };
  const driver = {
    steer: async () => ({ accepted: false, retryable: true }),
    // Not awaited inside the session's own hook; the session's execution.interrupted event confirms the stop.
    stop: async (agent, root, _id, _event, effect) => {
      if (beginSessionAbort(c, root, effect, () => ctx.session.interrupt({ sessionID: agent }))) {
        const sent = used.get(agent)?.get(hash([root, agent]));
        if (sent?.binding.epoch === effect.epoch) sent.binding = { ...sent.binding, controlGeneration: effect.controlGeneration };
      }
      return { confirmed: false };
    }
  };
  const quiet = { ...driver, canSteer: () => false };
  // The text is written into the request's input or the tool's result before the callback returns: the host handoff.
  const delivering = (session, emit) => ({
    ...driver,
    canSteer: agent => agent === session,
    steer: async (agent, text, key) => (agent === session ? (emit(text, key), { accepted: true }) : driver.steer(agent, text, key))
  });
  // order: the event's place in the stream, for a use an event reports (two events of one millisecond keep their order).
  const use = (session, binding, at = Date.now(), order = null) => {
    const m = used.get(session) ?? used.set(session, new Map()).get(session);
    const key = hash([binding.root, binding.agent]);
    // Delivery may be published after the model hook. Keep the binding that
    // will receive the step's usage when both name the same execution.
    const sent = m.get(key)?.binding;
    if (order !== null && sent && sent.runId === binding.runId && sent.epoch === binding.epoch && sent.turn === binding.turn)
      binding = sent;
    m.set(key, { binding, at, order });
  };
  // The latest user message names the request; one OpenCode wrote itself (a background helper's result) continues the
  // session's latest request. A request or helper that already finished works on under it again.
  function requestBinding(session, messages) {
    const user = messages.findLast(m => m?.role === 'user' && typeof m.id === 'string');
    let binding = (user && !c.lookup(session, user.id) && c.continueRoot(session, user.id)) || c.require(session, user?.id);
    if (!c.tracking(binding)) {
      const identity = ['request', String(user?.id)];
      binding = (binding.parent ? c.revive(binding, identity) : c.resumeRoot(binding, identity)) || binding;
    }
    current.set(session, binding);
    use(session, binding);
    return binding;
  }
  function release(entry) {
    if (!entry.open) return;
    entry.open = false;
    open.get(entry.session)?.delete(entry);
    entry.done();
  }
  // Waits for the usage of the session's earlier requests and compactions, estimating any not reported in time from its input
  // (an exact report replaces it).
  async function settled(session) {
    const waiting = [...(open.get(session) ?? [])];
    if (!waiting.length) return;
    let timer;
    await Promise.race([
      Promise.all(waiting.map(e => e.settled)),
      new Promise(r => {
        timer = setTimeout(r, settleMs);
      })
    ]);
    clearTimeout(timer);
    for (const e of waiting)
      if (e.open)
        await serial(session, async () => {
          if (e.open) {
            await c.approximate(e.binding, { activity: e.activity, inputChars: e.chars });
            release(e);
          }
        });
  }
  function pending(entry) {
    let done;
    Object.assign(entry, {
      open: true,
      settled: new Promise(r => {
        done = r;
      })
    });
    entry.done = done;
    (open.get(entry.session) ?? open.set(entry.session, new Set()).get(entry.session)).add(entry);
    return entry;
  }
  const failed = async (d, reported) => {
    const e = steps.get(d.assistantMessageID);
    if (!e) return;
    steps.delete(d.assistantMessageID);
    const t = reported
      ? {
          input: reported.input,
          output: (reported.output ?? 0) + (reported.reasoning ?? 0),
          reasoning: reported.reasoning,
          cache_read: reported.cache?.read,
          cache_write: reported.cache?.write
        }
      : undefined;
    await c.approximate(e.binding, { activity: e.activity, inputChars: e.chars, reported: t });
    release(e);
  };
  // A session's compactions run one at a time: a report belongs to the latest one admitted before it was written (another
  // may have been admitted since, once this one's wait ran out), and any earlier one still unreported never will be.
  async function compacted(session, d, event) {
    const list = compactions.get(session) ?? [],
      written = typeof event.created === 'number' ? event.created : Date.now();
    const run = runs.get(session)?.findLast(r => r.end === undefined),
      summary = held.get(session);
    if (run) run.end = written;
    // Every compaction run takes or discards the session's background summary.
    held.delete(session);
    const taken = list.splice(
        0,
        Math.max(
          0,
          list.findLastIndex(e => e.at < written)
        ) + 1
      ),
      entry = taken.pop();
    for (const e of taken) {
      release(e);
      await c.approximate(e.binding, { activity: e.activity, inputChars: e.chars });
    }
    // A report written in the millisecond a later compaction was admitted may be that one's own (a hook supplied its summary):
    // its usage is counted for that compaction's request too, so neither request can miss it.
    const owners = [...(entry ? [entry] : []), ...list.filter(e => e.at === written)];
    // A run that admitted no compaction of its own swapped in the background summary: its usage is that summary's, charged to the
    // request it was started in, even after that request ended. An admitted compaction is charged to its request likewise.
    if (!owners.length && run && summary?.at < run.start) owners.push(summary);
    // One charge per request, under its first owning compaction's activity, which replaces that activity's estimate.
    const charges = new Map();
    for (const e of owners) {
      const key = hash([e.binding.root, e.binding.agent]);
      if (charges.has(key)) continue;
      // Exact usage can arrive after the next model hook replaces the
      // finishing binding. Share only that execution's accounting control.
      const sent = used.get(session)?.get(key)?.binding,
        b = e.binding;
      const same =
        sent && sent.runId === b.runId && sent.turn === b.turn && sent.epoch === b.epoch && sent.controlGeneration === b.controlGeneration;
      charges.set(key, same ? { ...e, binding: accountingCopy(sent, b) } : e);
    }
    try {
      const model = d.model ? { provider: d.model.providerID, model: d.model.id } : (models.get(session) ?? {}),
        tokens = nativeTokens(d.tokens);
      const reported = reportedTokens(d.tokens);
      if (!charges.size) {
        const binding = current.get(session);
        if (reported && binding && c.tracking(binding))
          await c.sideUsage(binding, {
            activity: `compaction:${event.id}`,
            provider: model.provider,
            model: model.model,
            tokens,
            semantics: exclusiveTokens
          });
        return;
      }
      for (const e of charges.values()) {
        // A report without usage is no evidence that nothing was spent (a provider need not report usage, and OpenCode counts what
        // it misses as zero): the compaction costs nothing only if a hook supplied its summary, so no model request was made.
        // Otherwise it keeps its estimate from its input, as does one whose usage cannot be priced. A failed compaction's report
        // names no model: its usage is priced at the compaction's own.
        const own = d.model ? model : e.model;
        if (!reported && event.type === 'session.compaction.ended' && e.supplied())
          await c.usage(e.binding, {
            activity: e.activity,
            provider: e.model.provider,
            model: e.model.model,
            tokens: nativeTokens(NO_TOKENS),
            semantics: exclusiveTokens
          });
        else if (
          !reported ||
          (await c.sideUsage(e.binding, {
            activity: e.activity,
            provider: own.provider,
            model: own.model,
            tokens,
            semantics: exclusiveTokens
          })) !== 'counted'
        )
          await c.approximate(e.binding, { activity: e.activity, inputChars: e.chars });
      }
    } finally {
      if (entry) release(entry);
    }
  }
  async function ended(session, event, order) {
    const at = typeof event.created === 'number' ? event.created : Date.now(),
      identity = `${event.type}:${event.id}`,
      finished = new Map();
    for (const [key, { binding, at: last, order: seen }] of used.get(session) ?? []) {
      if (last > at || (last === at && !(seen !== null && seen < order))) continue;
      used.get(session).delete(key);
      finished.set(key, binding);
    }
    const mine = e => finished.has(hash([e.binding.root, e.binding.agent]));
    queued.set(
      session,
      (queued.get(session) ?? []).filter(e => !mine(e))
    );
    for (const [id, e] of steps) if (e.session === session && mine(e)) steps.delete(id);
    // oxlint-disable-next-line unicorn/no-useless-spread -- release removes entries from the array being visited.
    for (const e of [...(open.get(session) ?? [])]) if (mine(e)) release(e);
    // A compaction runs inside its execution, so its report comes before the execution's end: one admitted before the end and
    // unreported by then (another hook refused it) never will be, whichever request it served. One admitted outside every
    // compaction run may be a background summary, held for a later run.
    const stale = e => mine(e) || (typeof event.created === 'number' && e.at < event.created);
    const inside = e => (runs.get(session) ?? []).some(r => r.start <= e.at && !(r.end < e.at));
    const dropped = [];
    compactions.set(
      session,
      (compactions.get(session) ?? []).filter(e => {
        if (!stale(e)) return true;
        release(e);
        if (!inside(e)) held.set(session, e);
        dropped.push(e);
        return false;
      })
    );
    runs.delete(session);
    // Unreported by now, each is estimated from its input, before a finishing request's other requests in flight are settled
    // (which knows no compaction's input); a held summary's later report replaces the estimate.
    for (const e of dropped) await c.approximate(e.binding, { activity: e.activity, inputChars: e.chars });
    for (const binding of finished.values()) {
      await c.settleInflight(binding, identity);
      c.confirmStop(binding, identity);
      if (event.type === 'session.execution.succeeded' && c.lookup(session)?.turn === binding.turn) {
        // A synthetic inbox entry wakes the same session without running the user prompt hook.
        const attempt = await c.stopAttempt(binding, {
          id: identity,
          resume: text => ctx.session.synthetic({ sessionID: session, text, resume: true })
        });
        if (!attempt.allowStop) continue;
      }
      c.finish(binding, identity);
    }
  }
  const handlers = {
    'session.inbox.delivered': (d, event, order) => {
      const binding = c.lookup(d.sessionID, d.inboxID);
      if (binding) use(d.sessionID, binding, event.created, order);
    },
    'session.step.started': d => {
      const e = queued.get(d.sessionID)?.shift();
      if (!e) return;
      if (d.model?.providerID && d.model?.id) e.model = { provider: d.model.providerID, model: d.model.id };
      steps.set(d.assistantMessageID, e);
    },
    'session.step.ended': async d => {
      const e = steps.get(d.assistantMessageID);
      if (!e) return;
      steps.delete(d.assistantMessageID);
      if (!reportedTokens(d.tokens)) await unreported(c, e.binding, e.activity, e.chars, d.assistantMessageID);
      else
        await c.usage(e.binding, {
          activity: e.activity,
          provider: e.model.provider,
          model: e.model.model,
          tokens: nativeTokens(d.tokens),
          semantics: exclusiveTokens
        });
      release(e);
    },
    'session.step.failed': d => failed(d, d.tokens),
    'session.retry.scheduled': d => failed(d),
    'session.compaction.started': (d, event) => {
      (runs.get(d.sessionID) ?? runs.set(d.sessionID, []).get(d.sessionID)).push({
        start: typeof event.created === 'number' ? event.created : Date.now()
      });
    },
    'session.compaction.ended': (d, event) => compacted(d.sessionID, d, event),
    'session.compaction.failed': (d, event) => compacted(d.sessionID, d, event),
    'session.execution.succeeded': (d, event, order) => ended(d.sessionID, event, order),
    'session.execution.failed': (d, event, order) => ended(d.sessionID, event, order),
    'session.execution.interrupted': (d, event, order) => ended(d.sessionID, event, order),
    'session.deleted': async (d, event) => {
      const binding = c.lookup(d.sessionID);
      if (!binding || !c.openTurn(binding)) return;
      await c.settleInflight(binding, `${event.type}:${event.id}`);
      c.finish(binding, `${event.type}:${event.id}`);
    }
  };
  await ctx.tool.transform(editor => {
    for (const [name, description] of [
      [STATUS_NAME, STATUS_DESCRIPTION],
      [CLOCK_NAME, CLOCK_DESCRIPTION]
    ])
      editor.add({
        name,
        description,
        input: STATUS_INPUT,
        options: { codemode: false },
        execute: async (_input, context) => ({ content: [{ type: 'text', text: c.status(c.require(context.sessionID), undefined, name) }] })
      });
  });
  await ctx.session.hook('prompt', async e => {
    const received = c.runtime.now();
    const session = e.sessionID,
      turn = e.messageID,
      text = typeof e.prompt?.text === 'string' ? e.prompt.text : '';
    seen.add(session);
    const native = await ctx.session.get({ sessionID: session });
    check(native?.id === session, 'identity', 'OpenCode did not return the requested session identity.');
    // A helper session (the subagent tool) is attached to its parent's request when its first prompt arrives; a later prompt
    // (the parent continuing it by sessionID) is more input for it within that request, and joins the parent's current request
    // when the parent continues it from another one.
    let binding;
    if (!native.parentID)
      binding = c.receive(session, turn, text, {
        cwd: ctx.location?.directory,
        received,
        explicit: explicitRequest(text) || (e.prompt?.skills ?? []).some(s => ['hurry-up', 'persist'].includes(s?.id))
      });
    else {
      const parent = current.get(native.parentID) ?? c.lookup(native.parentID),
        earlier = c.lookup(session);
      binding =
        earlier && (!parent || hash(earlier.root) === hash(parent.root))
          ? c.receive(session, turn, text)
          : c.attach(parent ?? c.require(native.parentID), session, turn);
    }
    current.set(session, binding);
    await c.select(
      binding,
      native.model?.providerID && native.model?.id ? { provider: native.model.providerID, model: native.model.id } : undefined
    );
    // The announcement is part of the stored user message: OpenCode 2 prompts have no model-only parts.
    const guidance = c.guidance(binding);
    if (guidance && e.prompt) e.prompt.text = text ? `${text}\n\n${guidance}` : guidance;
  });
  await ctx.session.hook('context', async e => {
    const session = e.sessionID;
    seen.add(session);
    await settled(session);
    const binding = requestBinding(session, e.messages ?? []),
      model = { provider: e.model?.providerID, model: e.model?.id },
      n = c.sequence(`model:${session}`);
    models.set(session, model);
    await c.select(binding, model);
    const r = await c.boundary(
      binding,
      { id: `model:${session}:${n}`, work: 'model', billable: true },
      delivering(session, text => {
        const last = e.messages.at(-1);
        if (last?.role === 'user' && Array.isArray(last.content)) last.content.push({ type: 'text', text });
        else e.messages.push({ role: 'user', content: [{ type: 'text', text }] });
      })
    );
    // Unknown cost cannot authorize another request. A thrown hook fails the session's execution.
    if (!r.allow) throw new Error(BLOCKED);
    const activity = `request:${session}:${n}`;
    await c.expect(binding, activity, model);
    (queued.get(session) ?? queued.set(session, []).get(session)).push(
      pending({ session, binding, activity, model, chars: textSize([e.system, e.messages]) })
    );
  });
  // A compaction is admitted like any model request; nothing is delivered into it, and its usage is counted when it ends, before
  // the session's next model request is admitted (which waits for it as for a step's usage).
  await ctx.session.hook('compaction', async e => {
    const session = e.sessionID;
    seen.add(session);
    await settled(session);
    const binding = requestBinding(session, e.messages ?? []),
      n = c.sequence(`model:${session}`);
    const r = await c.boundary(binding, { id: `model:${session}:${n}`, work: 'model', billable: true }, quiet);
    if (!r.allow) throw new Error(BLOCKED);
    // Registered as its request's cost from the start, so a compaction OpenCode never reports (a background summary it
    // discards) is estimated rather than left out.
    const activity = `compaction:${session}:${n}`,
      model =
        e.model?.providerID && e.model?.id
          ? { provider: e.model.providerID, model: e.model.id }
          : (models.get(session) ?? c.selectedModel(binding));
    await c.expect(binding, activity, model, { side: true });
    // OpenCode hands every plugin's hook the same event: one that sets a (truthy) result supplies the summary, and no model request
    // is made.
    (compactions.get(session) ?? compactions.set(session, []).get(session)).push(
      pending({
        session,
        binding,
        activity,
        model,
        chars: textSize([e.system, e.messages]),
        supplied: () => Boolean(e.result),
        compaction: true,
        at: Date.now()
      })
    );
  });
  await ctx.tool.hook('execute.before', async e => {
    const binding = current.get(e.sessionID) ?? c.require(e.sessionID);
    if (PRODUCT_TOOLS.includes(e.tool)) return;
    if (
      await c.command(binding, e.tool, e.input, {
        cwd: ctx.location?.directory,
        model: models.get(e.sessionID),
        driver: quiet,
        inputChars: activity => [...(open.get(e.sessionID) ?? [])].find(entry => entry.activity === activity)?.chars
      })
    )
      return;
    // Policy alone decides whether this call runs; due reminders wait for its result or the next request (as on 1.x).
    const id = `pre:${e.messageID}:${e.id}`,
      r = await c.boundary(binding, { id, ...toolWork('opencode', e.tool, e.input), billable: true }, quiet);
    if (!r.allow) refuseTool(c, binding, r, id);
  });
  await ctx.tool.hook('execute.after', async e => {
    const binding = current.get(e.sessionID) ?? c.require(e.sessionID);
    if (PRODUCT_TOOLS.includes(e.tool) && c.inactiveTool(binding, e.tool)) return;
    const result = e.status === 'completed' ? e.result : null,
      writable = typeof result?.content === 'string' || Array.isArray(result?.content) || typeof e.error?.message === 'string';
    await c.afterTool(
      binding,
      { id: `post:${e.messageID}:${e.id}`, work: 'tick' },
      writable
        ? delivering(e.sessionID, text => {
            if (!result) e.error.message += '\n' + text;
            else if (typeof result.content === 'string') result.content += '\n' + text;
            else result.content.push({ type: 'text', text });
          })
        : quiet,
      e.tool,
      result ?? { error: e.error },
      e.status === 'error',
      e.input
    );
  });
  const stop = new AbortController();
  void (async () => {
    try {
      let order = 0;
      for await (const event of ctx.event.subscribe({ signal: stop.signal })) {
        const d = event?.data,
          handler = handlers[event?.type],
          at = ++order;
        if (handler && typeof d?.sessionID === 'string' && seen.has(d.sessionID))
          serial(d.sessionID, () => handler(d, event, at)).catch(() => {});
      }
    } catch {
      /* The subscription ended. */
    }
  })();
  return async () => {
    stop.abort();
    await Promise.all(jobs.values());
  };
}
