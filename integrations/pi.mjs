import { randomUUID } from 'node:crypto';
import {
  Controller,
  CONTROL_NAME,
  CONTROL_SCHEMA,
  CLOCK_NAME,
  CLOCK_DESCRIPTION,
  STATUS_NAME,
  CONTROL_DESCRIPTION,
  STATUS_DESCRIPTION,
  CONTROL_DEPRECATED,
  INACTIVE_TOOL_TEXT,
  PRODUCT_TOOLS,
  toolWork,
  emptyTokens,
  exclusiveTokens,
  safeError,
  textSize,
  packageVersion
} from './common.mjs';
import { withdrawal } from '../src/intent.mjs';
import { check, hash } from '../src/value.mjs';

/** Auto-discovered Pi extension. No subprocess or alternative agent loop. */
export function extension(pi, configFile, options = {}) {
  const c = new Controller(configFile, options);
  c.noteHost(options.hostVersion ?? packageVersion(process.argv[1] ?? '', ['@earendil-works/pi-coding-agent']));
  // A Pi process that exits ends every participant it still drives.
  c.finishAtExit('pi-exit');
  let current = null,
    ctx,
    timer,
    serial = Promise.resolve(),
    activity,
    contextAdmission = null,
    abortPending = false,
    interrupted = false,
    contextChars = 0,
    carrying = null,
    captureFailure = null;
  function capture(session, turn, prompt) {
    try {
      const binding = c.receive(session, turn, prompt, { cwd: ctx.cwd });
      captureFailure = null;
      return binding;
    } catch (error) {
      captureFailure = safeError(error);
      throw error;
    }
  }
  const model = context => ({ provider: context.model?.provider, model: context.model?.id });
  const enqueue = fn => {
    const result = serial.then(fn);
    serial = result.catch(() => {});
    return result;
  };
  // Pi makes model requests of its own outside the conversation and records each one's usage in the session journal, not as a
  // message: a compaction (automatic or /compact) and a /tree branch summary, made with the session's model (the entry names
  // none), and from 1.0.0 a cache warm (a usage entry of kind cache_warm, naming its served model). Each is
  // counted once from the request's hurry-up-root entry. Under a cost limit, retry unpriced entries on the
  // next pass. A summary an extension supplied (fromHook) may come from any model and is not counted.
  const counted = new Set();
  async function journal(context) {
    if (!current || !c.tracking(current)) return 0;
    let entries;
    try {
      entries = context?.sessionManager?.getEntries?.();
    } catch {
      return 0;
    }
    if (!Array.isArray(entries)) return 0;
    const binding = current,
      start = entries.findLastIndex(e => e?.type === 'custom' && e.customType === 'hurry-up-root' && e.data?.turn === binding.turn);
    if (start < 0) return 0;
    const prices = new Map();
    let recorded = 0;
    for (const entry of entries.slice(start + 1)) {
      const warm = entry?.type === 'usage' && entry.kind === 'cache_warm',
        summary = ['compaction', 'branch_summary'].includes(entry?.type) && !entry.fromHook;
      if ((!warm && !summary) || typeof entry.id !== 'string' || counted.has(entry.id)) continue;
      try {
        const u = entry.usage ?? {},
          n = v => (Number.isSafeInteger(v) && v > 0 ? v : 0);
        const tokens = {
          ...emptyTokens(),
          input: n(u.input),
          output: n(u.output),
          cache_read: n(u.cacheRead),
          cache_write: n(u.cacheWrite)
        };
        const served = warm ? { provider: entry.provider, model: entry.model } : model(context);
        const outcome = await c.sideUsage(
          binding,
          { activity: `pi-journal:${binding.session}:${entry.id}`, ...served, tokens, semantics: exclusiveTokens },
          prices
        );
        if (outcome !== 'retry') counted.add(entry.id);
        if (outcome === 'counted') recorded++;
      } catch {
        /* Tried again at the next sweep. */
      }
    }
    return recorded;
  }
  const driver = {
    // While an attempt carries this participant's transient context reminder, no other boundary may claim it.
    canSteer: agent => agent === current?.agent && !carrying,
    canStop: agent => agent === current?.agent,
    steer: async (agent, text, key) => {
      check(current?.agent === agent, 'steering', 'The active Pi context does not own this participant.');
      // Checked in Pi 0.84.4, 0.86.1, 1.0.0, 1.3.0, 1.4.0 and 1.5.0: explicit triggerTurn:false defers
      // until settlement. Omission steers while running, appends when idle,
      // and never starts an idle turn (only triggerTurn:true does that).
      pi.sendMessage({ customType: 'hurry-up', content: text, display: true, details: { effectId: key } }, { deliverAs: 'steer' });
      return { accepted: true };
    },
    stop: async agent => {
      check(current?.agent === agent, 'stop', 'The active Pi context does not own this participant.');
      abortPending = true;
      ctx.abort();
      return { confirmed: ctx.isIdle() === true };
    }
  };
  // Pi 0.84.4, 0.86.1, 1.0.0, 1.3.0 and 1.4.0 queue each steer, drain one per model request, and keep requesting while any
  // is queued, even after a tool-free final answer. Tool, timer and fallback-admission boundaries are
  // therefore policy-only (remind:false) for this participant and never use its steering queue; its due
  // reminders reach the model only as transient context before each request. Stops and other participants are unchanged.
  const quiet = {
    ...driver,
    canSteer: agent => agent !== current?.agent && driver.canSteer(agent),
    steer: async (agent, text, key) => (agent === current?.agent ? { accepted: false } : driver.steer(agent, text, key))
  };
  function restore(context) {
    ctx = context;
    interrupted = false;
    const session = context.sessionManager.getSessionId();
    const entry = [...context.sessionManager.getEntries()].reverse().find(e => e.type === 'custom' && e.customType === 'hurry-up-root');
    current = entry ? c.lookup(session, entry.data.turn) : c.lookup(session);
  }
  // Pi 0.84.4 through 1.4.0 apply setActiveTools to the next model request (each turn refreshes its tool snapshot from the
  // session's active set). Status and clock are offered only while this root's budget is active; the deprecated
  // control tool stays registered but is never offered. All are registered with defaultActive: false. Pi 0.84.4 and 0.86.1
  // ignore it and start every extension tool active (session_start drops them); from 1.4.0 a resumed session and /tree
  // navigation also activate every extension tool the branch never added or removed unless it is registered so. /tree also
  // restores the tools its target branch recorded, such as a finished request's status tool, so session_tree offers the set
  // again, as does every before_agent_start, a run an extension starts while idle included. Other tools keep their state. A
  // changed set is sent in full, which can cost the provider's cached prefix once.
  async function offer() {
    const wanted = current && c.active(current) ? [STATUS_NAME, CLOCK_NAME] : [];
    const known = new Set(pi.getAllTools().map(t => t.name)),
      active = pi.getActiveTools();
    const next = [...active.filter(name => !PRODUCT_TOOLS.includes(name)), ...wanted.filter(name => known.has(name))];
    if (next.join('\n') !== active.join('\n')) await pi.setActiveTools(next);
  }
  function schedule() {
    clearTimeout(timer);
    if (!current || !c.active(current)) return;
    const state = c.runtime.read(current.root),
      limit = state?.intent.limits.timeMs;
    if (limit === undefined) return;
    const fraction = state.elapsed / Math.max(limit, 1),
      next = state.config.thresholds.find(x => x > fraction);
    const delay = Math.max(
      100,
      next ? Math.ceil(limit * next - state.elapsed) : state.triggered ? state.config.intervalMs : limit - state.elapsed
    );
    timer = setTimeout(() => {
      void enqueue(async () => {
        if (current && !ctx.isIdle()) await c.boundary(current, { id: `timer:${randomUUID()}`, work: 'tick', remind: false }, quiet);
        schedule();
      }).catch(() => {
        ctx.abort();
      });
    }, delay);
    timer.unref?.();
  }
  pi.on('session_start', (_event, context) => {
    restore(context);
    if (current) c.continuation(current, 'native-session-start', [context.sessionManager.getSessionId(), current.turn]);
    // Offered again at before_agent_start, which awaits it; a failure here only leaves the earlier tool set.
    schedule();
    offer().catch(() => {});
  });
  pi.on('session_tree', async (_event, context) => {
    ctx = context;
    await offer();
  });
  pi.on('input', (event, context) => {
    ctx = context;
    // A human can withdraw in flight without starting a turn or resetting pending usage.
    if (current && withdrawal(event.text)) {
      if (event.source !== 'interactive') return { action: 'continue' };
      if (event.streamingBehavior) {
        c.receive(context.sessionManager.getSessionId(), current.turn, event.text, { steer: true });
        offer().catch(() => {});
        schedule();
        return { action: 'continue' };
      }
    }
    // Extension steering, retries, and ordinary in-flight user steering retain the root.
    if (event.source === 'extension' || event.streamingBehavior) return { action: 'continue' };
    const session = context.sessionManager.getSessionId(),
      turn = randomUUID();
    current = capture(session, turn, event.text);
    pi.appendEntry('hurry-up-root', { turn });
    activity = null;
    contextAdmission = null;
    interrupted = false;
    offer().catch(() => {});
    schedule();
    return { action: 'continue' };
  });
  pi.on('before_agent_start', async (event, context) => {
    ctx = context;
    // A failed input callback is swallowed by Pi. Only a new successfully captured user input may clear that failure.
    check(captureFailure === null, 'pi-capture', captureFailure);
    interrupted = false;
    // Pi 1.2.0+ also fires this for a run an idle sendMessage(..., { triggerTurn: true }) starts (messageType "custom", no prompt). It
    // is no user request: nothing is captured or announced, and an active request continues through context as such turns did before.
    if (typeof event.prompt !== 'string') {
      await offer();
      return;
    }
    if (!current) {
      // SDK entry points can bypass input. Capture at this earliest available
      // boundary and disclose that it is after user-input expansion.
      const turn = randomUUID();
      current = capture(context.sessionManager.getSessionId(), turn, event.prompt);
      pi.appendEntry('hurry-up-root', { turn });
    }
    await c.select(current, model(context));
    await offer();
    schedule();
    const text = c.guidance(current);
    if (!text) return;
    return { message: { customType: 'hurry-up', content: text, display: true } };
  });
  pi.on('context', async (event, context) =>
    enqueue(async () => {
      // Since Pi 0.87.0 the context callback sees no system messages: this size (the estimate for a failed request) leaves the
      // system prompt out.
      ctx = context;
      contextChars = textSize(event.messages);
      if (carrying) {
        c.withdraw(carrying);
        carrying = null;
      }
      if (!current || !c.active(current)) return;
      await c.select(current, model(context));
      // Usage of the host's own side requests made since the last model request (its journal) counts before this admission.
      await journal(context);
      // This callback precedes payload construction. A reminder first due here
      // belongs in this request, not a steering queue for a later model turn.
      // The copy exists only in this attempt, so it is handed off when the attempt's assistant message ends
      // without error. An errored or aborted attempt leaves the effect pending, and the next context callback
      // (Pi auto-retry, overflow recovery) delivers it again.
      const messages = [],
        id = `context:${randomUUID()}`;
      contextAdmission = await c.boundary(
        current,
        { id, work: 'model', billable: true },
        {
          ...driver,
          transportAck: true,
          steer: async (agent, text, key) => {
            if (agent !== current.agent) return driver.steer(agent, text, key);
            messages.push({
              role: 'custom',
              customType: 'hurry-up',
              content: text,
              display: true,
              details: { effectId: key },
              timestamp: Date.now()
            });
            return { queued: true };
          }
        }
      );
      if (messages.length) {
        carrying = id;
        return { messages: [...event.messages, ...messages] };
      }
    })
  );
  // Kept registered for one release, never offered: Hurry Up reads limits itself, so a call changes nothing.
  pi.registerTool({
    name: CONTROL_NAME,
    label: 'Hurry Up (deprecated)',
    description: CONTROL_DESCRIPTION,
    parameters: CONTROL_SCHEMA,
    defaultActive: false,
    execute: async () => ({ content: [{ type: 'text', text: CONTROL_DEPRECATED }], details: {} })
  });
  for (const [name, description, label] of [
    [STATUS_NAME, STATUS_DESCRIPTION, 'Hurry Up status'],
    [CLOCK_NAME, CLOCK_DESCRIPTION, 'Hurry Up clock']
  ])
    pi.registerTool({
      name,
      label,
      description,
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      defaultActive: false,
      execute: async () => ({
        content: [{ type: 'text', text: current ? c.status(current, undefined, name) : INACTIVE_TOOL_TEXT }],
        details: {}
      })
    });
  pi.on('tool_call', async (event, context) =>
    enqueue(async () => {
      ctx = context;
      check(current, 'identity', 'No original Pi request was captured.');
      if (PRODUCT_TOOLS.includes(event.toolName)) return;
      let command;
      try {
        command = await c.command(current, event.toolName, event.input, {
          cwd: ctx.cwd,
          model: model(context),
          driver: quiet,
          inputChars: contextChars
        });
      } catch (error) {
        if (error?.code === 'command-host') return { block: true, reason: `HURRYUP: ${safeError(error)}` };
        throw error;
      }
      if (command) {
        await offer();
        schedule();
        return;
      }
      const result = await c.boundary(
        current,
        {
          id: `pre:${current.session}:${event.toolCallId}`,
          ...toolWork('pi', event.toolName, event.input),
          billable: true,
          remind: false
        },
        quiet
      );
      if (!result.allow) return { block: true, reason: c.refusal(current, result) };
    })
  );
  pi.on('tool_result', async (event, context) =>
    enqueue(async () => {
      ctx = context;
      // Sweep side requests after each message and tool, and before the turn ends.
      await journal(context);
      // A product-tool call with nothing to act on records nothing, after the call as in its no-op result.
      if (!current || (PRODUCT_TOOLS.includes(event.toolName) && c.inactiveTool(current, event.toolName))) return;
      // Pi 0.99.0+: a tool another tool called (codemode, built-in MCP; parentToolCallId) has its usage summed into the calling
      // tool's result, which is accounted once there.
      if (event.usage && !event.parentToolCallId) {
        // A third-party tool's aggregate carries no provider/model breakdown.
        // Register it as unknown rather than guessing the selected root model.
        c.event(current, {
          id: `nested:${current.session}:${event.toolCallId}`,
          type: 'expect',
          activity: `nested:${current.session}:${event.toolCallId}`
        });
      }
      // Only a loop break rides this tool result. Regular reminders still belong to the next transient context.
      const extra = [];
      const post = { id: `post:${current.session}:${event.toolCallId}`, work: 'tick', remind: false };
      await c.afterTool(
        current,
        post,
        {
          ...quiet,
          canSteer: agent => agent === current.agent && !carrying,
          steer: async (_agent, text) => {
            extra.push({ type: 'text', text });
            return { accepted: true };
          }
        },
        event.toolName,
        event,
        false,
        event.input
      );
      if (extra.length) return { content: [...(event.content ?? []), ...extra] };
    })
  );
  pi.on('before_provider_request', async (_event, context) =>
    enqueue(async () => {
      ctx = context;
      try {
        check(captureFailure === null, 'pi-capture', captureFailure);
        if (!current) return;
        // Side usage recorded after the context admission (a price found only now) is admitted again with it.
        if (await journal(context)) contextAdmission = null;
        const attempt = c.sequence(`request:${current.session}:${current.turn}`);
        // Do not queue another steer after this request's context was built:
        // it would manufacture a follow-up on every completed model response.
        const result =
          contextAdmission ??
          (await c.boundary(current, { id: `admit:${current.session}:${attempt}`, work: 'model', billable: true, remind: false }, quiet));
        contextAdmission = null;
        check(result.allow, 'pi-admission', 'Additional model work is blocked by the requested constraints.');
        activity = `request:${current.session}:${current.turn}:${attempt}`;
        await c.expect(current, activity, model(context));
      }
      // Pi (0.84.4 through 1.4.0) reports a throw from this handler and sends the request anyway: abort() is what stops it.
      // This includes bookkeeping and state-read failures before the policy result exists.
      catch (error) {
        interrupted = true;
        ctx.abort();
        throw new Error(`HURRYUP: ${safeError(error)}`);
      }
    })
  );
  pi.on('message_end', async (event, context) =>
    enqueue(async () => {
      ctx = context;
      await journal(context);
      if (!current || event.message.role !== 'assistant') return;
      // Older Pi releases report cancellation on the assistant message rather than agent_settled.
      const failed =
        ['error', 'aborted', 'cancelled'].includes(event.message.stopReason) ||
        event.message.aborted === true ||
        event.message.cancelled === true;
      interrupted = failed;
      // A handoff that fails leaves the effect pending for the next context callback; usage is still recorded.
      if (carrying) {
        try {
          if (failed) c.withdraw(carrying);
          else c.handoff();
        } catch {
          /* Stays pending. */
        }
        carrying = null;
      }
      const u = event.message.usage;
      const request = activity ?? `message:${hash(event.message)}`;
      // Pi initializes usage to zero, so a response without counted tokens need not be free.
      const reported = [u?.input, u?.output, u?.cacheRead, u?.cacheWrite].some(n => n > 0);
      if (failed || !reported) {
        // No final native usage: estimate from partial host counts and the visible context/output text.
        const out = (event.message.content ?? [])
          .map(part => (typeof part?.text === 'string' ? part.text : typeof part?.thinking === 'string' ? part.thinking : ''))
          .join('').length;
        await c.approximate(current, {
          activity: request,
          inputTokens: (u?.input ?? 0) + (u?.cacheRead ?? 0) + (u?.cacheWrite ?? 0),
          outputTokens: u?.output ?? 0,
          inputChars: contextChars,
          outputChars: out
        });
      } else
        await c.usage(current, {
          activity: request,
          provider: event.message.provider ?? context.model?.provider,
          model: event.message.model ?? context.model?.id,
          final: true,
          tokens: {
            ...emptyTokens(),
            input: u?.input,
            output: u?.output,
            cache_read: u?.cacheRead,
            cache_write: u?.cacheWrite,
            reasoning: 0
          },
          semantics: exclusiveTokens
        });
      activity = null;
    })
  );
  pi.on('agent_settled', async (event, context) => {
    // Interactive input can replace current while settlement is queued or awaiting usage.
    const binding = current;
    if (!binding) return;
    return enqueue(async () => {
      const cancelled = binding !== current || abortPending || Boolean(event?.aborted) || interrupted;
      const inputChars = contextChars;
      if (binding === current) {
        ctx = context;
        clearTimeout(timer);
        if (carrying) {
          c.withdraw(carrying);
          carrying = null;
        }
        interrupted = false;
        const confirm = abortPending;
        abortPending = false;
        await journal(context);
        if (confirm) c.confirmStop(binding, `pi-settled:${binding.turn}`);
      }
      // Settlement ends native attempts. An attempt without final native usage is never free: it
      // gets an approximate estimate from host-stored context and the visible context size.
      for (const [request, agent] of Object.entries(c.runtime.read(binding.root)?.inflight ?? {})) {
        if (agent !== binding.agent) continue;
        c.event(binding, { id: `settled-attempt:${request}`, type: 'attempt-end', activity: request });
        await c.approximate(binding, { activity: request, inputChars });
      }
      if (!cancelled && binding === current) {
        const attempt = await c.stopAttempt(binding, {
          resume: content =>
            pi.sendMessage({ customType: 'hurry-up', content, display: true }, { deliverAs: 'followUp', triggerTurn: true })
        });
        if (!attempt.allowStop) {
          schedule();
          return;
        }
      }
      c.finish(binding, `settled:${binding.turn}`);
    });
  });
  pi.on('session_shutdown', () => {
    clearTimeout(timer);
  });
  return { controller: c, current: () => current, driver, quiet };
}
