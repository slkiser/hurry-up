import { beginSessionAbort } from './routing.mjs';
import {
  Controller,
  CONTROL_NAME,
  CLOCK_NAME,
  CLOCK_DESCRIPTION,
  STATUS_NAME,
  CONTROL_DESCRIPTION,
  STATUS_DESCRIPTION,
  CONTROL_DEPRECATED,
  PRODUCT_TOOLS,
  toolWork,
  textContent,
  exclusiveTokens,
  textSize,
  packageVersion
} from './common.mjs';
import { check, hash } from '../src/value.mjs';

import { OPENCODE_PACKAGES, nativeTokens, BLOCKED, reportedTokens, unreported, refuseTool } from './opencode-shared.mjs';

// OpenCode 1.x (checked: 1.18.27): the default export's server(input).
export async function createPlugin({ client, directory }, configFile, tool, options = {}) {
  const c = new Controller(configFile, options);
  c.noteHost(options.hostVersion ?? packageVersion(process.execPath, OPENCODE_PACKAGES));
  // `opencode run` exits once its root session is idle; any helper session still running in this process ends with it.
  c.finishAtExit('opencode-exit');
  // summaries: per session, its latest compaction, registered at admission with the input it summarizes. summarized: per summary
  // message id, the compaction it answers (claimed by its first report, so a repeated report replaces its usage).
  const followUps = new Map(),
    lastMessage = new Map(),
    aborted = new Set(),
    models = new Map(),
    jobs = new Map(),
    assistants = new Map(),
    inputChars = new Map(),
    compacting = new Set(),
    summaries = new Map(),
    summarized = new Map();
  // A compaction still unreported when the session's next request is admitted (or the session ends) is estimated from its input
  // at the model its summary message names; with no summary message seen yet its cost stays unknown (the conversation's model it
  // was registered with is only a stand-in). Its summary's report replaces the estimate.
  const unsettled = async session => {
    const s = summaries.get(session);
    if (s && !s.settled) {
      s.settled = true;
      await unreported(c, s.binding, s.activity, s.chars, 'compaction', s.served ?? null);
    }
  };
  const claim = info => {
    let entry = summarized.get(info.id);
    const pending = summaries.get(info.sessionID);
    if (!entry && pending && !pending.summary) {
      pending.summary = info.id;
      summarized.set(info.id, (entry = pending));
    }
    if (entry && info.providerID && info.modelID) entry.served = { provider: info.providerID, model: info.modelID };
    return entry;
  };
  const serial = (session, fn) => {
    const job = (jobs.get(session) ?? Promise.resolve()).then(fn);
    jobs.set(
      session,
      job.catch(() => {})
    );
    return job;
  };
  const driver = {
    // Runtime retains the effect until a native callback can carry its text.
    steer: async () => ({ accepted: false, retryable: true }),
    stop: async (agent, root, _id, _event, effect) => {
      // Do not await the loop being cancelled from inside that loop's callback.
      if (!beginSessionAbort(c, root, effect, () => client.session.abort({ path: { id: agent }, throwOnError: true }))) return false;
      const response = await client.session.status({ throwOnError: true });
      return { confirmed: response.data?.[agent]?.type === 'idle' };
    }
  };
  const delivering = (session, emit) => ({
    ...driver,
    canSteer: agent => agent === session,
    steer: async (agent, text, key) => {
      if (agent !== session) return driver.steer(agent, text, key);
      // The text is written into the host's pending model input (tool result or transformed
      // messages) before this callback returns, so the callback return is the host handoff.
      emit(text, key);
      return { accepted: true };
    }
  });
  async function nativeMessages(session) {
    const response = await client.session.messages({ path: { id: session }, query: { limit: 200 }, throwOnError: true });
    check(Array.isArray(response.data), 'identity', 'OpenCode did not supply the parent message provenance.');
    return response.data;
  }
  async function toolBinding(input) {
    const key = { tool: input.sessionID, call: input.callID },
      saved = c.bindings.read(key);
    if (saved) return saved;
    const message = (await nativeMessages(input.sessionID)).find(
      m => m.info.role === 'assistant' && m.parts.some(p => p.type === 'tool' && p.callID === input.callID)
    );
    check(message?.info.parentID, 'identity', 'OpenCode did not identify the user turn owning this tool call.');
    const binding = c.require(input.sessionID, message.info.parentID);
    c.bindings.transaction(key, () => ({ value: binding, result: null }));
    return binding;
  }
  async function bindingFor(session, turn, prompt, model) {
    const received = c.runtime.now();
    const native = await client.session.get({ path: { id: session }, throwOnError: true });
    check(native.data?.id === session, 'identity', 'OpenCode did not return the requested session identity.');
    if (native.data.parentID) {
      // The user turn of the latest task call that names this child (one that created it, or continued it with task_id)
      // owns it: a request the parent continues it from joins that request; one queued meanwhile does not.
      const message = (await nativeMessages(native.data.parentID)).findLast(
        m => m.info.role === 'assistant' && m.parts.some(p => p.type === 'tool' && p.state?.metadata?.sessionId === session)
      );
      const existing = c.lookup(session),
        owner = message?.info.parentID ? c.lookup(native.data.parentID, message.info.parentID) : undefined;
      if (existing && (!owner || hash(existing.root) === hash(owner.root))) return existing;
      check(message?.info.parentID, 'parentage', 'OpenCode did not identify the user turn that created this child.');
      return c.attach(owner ?? c.require(native.data.parentID, message.info.parentID), session, turn);
    }
    if (model) models.set(session, { provider: model.providerID, model: model.modelID });
    // The follow-up re-enters chat.message. Match only the id we issued for this session.
    const follow = followUps.get(turn);
    if (follow?.session === session) {
      followUps.delete(turn);
      return c.continueRoot(session, turn, follow);
    }
    return c.receive(session, turn, prompt, { cwd: directory, received });
  }
  // In 1.x headless runs the server exits at idle. Insert the follow-up before the loop checks its
  // final assistant message. noReply lets the running loop pick it up, without starting a competing loop.
  function noteMessage(session, id) {
    if (typeof id !== 'string' || !id) return;
    const prev = lastMessage.get(session);
    if (!prev || id > prev) lastMessage.set(session, id);
  }
  function nextMessageId(binding, assistant) {
    let ms = Date.now();
    const floor = [binding.turn, assistant, lastMessage.get(binding.session)]
      .filter(x => typeof x === 'string' && /^msg_[0-9a-f]{12}/i.test(x))
      .sort()
      .at(-1);
    if (floor) {
      const floorMs = Number.parseInt(floor.slice(4, 16), 16);
      if (Number.isFinite(floorMs) && ms <= floorMs) ms = floorMs + 1;
    }
    const prefix = ms.toString(16).padStart(12, '0');
    const id = `msg_${prefix}${hash([binding.root, binding.turn, assistant, prefix]).slice(0, 14)}`;
    noteMessage(binding.session, id);
    return id;
  }
  function attemptStop(binding, assistant) {
    return c.stopAttempt(binding, {
      id: assistant,
      resume: async text => {
        const messageID = nextMessageId(binding, assistant);
        followUps.set(messageID, binding);
        const request = {
          path: { id: binding.session },
          body: { messageID, parts: [{ type: 'text', text, synthetic: true }] },
          throwOnError: true
        };
        try {
          if (assistant) await client.session.prompt({ ...request, body: { ...request.body, noReply: true } });
          else await client.session.promptAsync(request);
        } catch (error) {
          followUps.delete(messageID);
          throw error;
        }
      }
    });
  }
  const hooks = {
    // OpenCode 1.18.27 plugin tools are static: its tool.definition hook receives only the tool id, not the session. The
    // descriptions say when to call, and a call with no effect (the deprecated control tool, status without a budget)
    // returns its text without effects.
    tool: {
      [CONTROL_NAME]: tool({ description: CONTROL_DESCRIPTION, args: {}, execute: async () => CONTROL_DEPRECATED }),
      [CLOCK_NAME]: tool({
        description: CLOCK_DESCRIPTION,
        args: {},
        execute: async (_args, ctx) => c.status(c.require(ctx.sessionID), undefined, CLOCK_NAME)
      }),
      [STATUS_NAME]: tool({ description: STATUS_DESCRIPTION, args: {}, execute: async (_args, ctx) => c.status(c.require(ctx.sessionID)) })
    },
    'chat.message': async (input, output) => {
      const turn = output.message.id ?? input.messageID;
      const binding = await bindingFor(input.sessionID, turn, textContent(output.parts), input.model);
      await c.select(binding, models.get(input.sessionID));
      const guidance = c.guidance(binding);
      if (guidance)
        output.parts.push({
          id: `prt_hurryup${hash(turn).slice(0, 20)}`,
          sessionID: input.sessionID,
          messageID: turn,
          type: 'text',
          text: guidance,
          synthetic: true
        });
    },
    'chat.params': async input => {
      // The session title (OpenCode's small model) and a compaction are side requests: neither is the conversation's model.
      if (input.agent === 'title' || input.agent === 'compaction') return;
      models.set(input.sessionID, { provider: input.model.providerID, model: input.model.id });
    },
    'tool.execute.before': async (input, output) => {
      await jobs.get(input.sessionID);
      const binding = await toolBinding(input);
      if (PRODUCT_TOOLS.includes(input.tool)) return;
      if (
        await c.command(binding, input.tool, output.args, {
          cwd: directory,
          model: models.get(input.sessionID),
          driver: { ...driver, canSteer: () => false },
          inputChars: activity => inputChars.get(activity)
        })
      )
        return;
      // Policy alone decides whether this call runs. Due reminders are not delivered here: a pre-tool hook can hand text to
      // the model only by throwing, which would refuse work the policy allows (in finish mode, every call after the limit).
      // They stay pending for this call's result (tool.execute.after) or the next model input.
      const r = await c.boundary(
        binding,
        { id: `pre:${input.callID}`, ...toolWork('opencode', input.tool, output.args), billable: true },
        { ...driver, canSteer: () => false }
      );
      // The next model request receives the thrown message: that is the host handoff for every due reminder it carries.
      if (!r.allow) refuseTool(c, binding, r, `pre:${input.callID}`);
    },
    'tool.execute.after': async (input, output) => {
      const binding = await toolBinding(input);
      // A product-tool call with nothing to act on records nothing, after the call as in its no-op result.
      if (PRODUCT_TOOLS.includes(input.tool) && c.inactiveTool(binding, input.tool)) return;
      await c.afterTool(
        binding,
        { id: `post:${input.callID}`, work: 'tick' },
        delivering(input.sessionID, text => {
          output.output += '\n' + text;
        }),
        input.tool,
        output,
        false,
        input.args
      );
    },
    // OpenCode's compaction (SessionCompaction.process) runs this, then the messages transform below on a copy of the history it
    // summarizes. That transform belongs to the session's running request, not to the last user turn in the copy.
    'experimental.session.compacting': async input => {
      compacting.add(input.sessionID);
    },
    'experimental.chat.messages.transform': async (_input, output) => {
      const last = output.messages.at(-1),
        session = last?.info?.sessionID;
      if (!session) return;
      await jobs.get(session);
      const summarizing = compacting.delete(session);
      if (!summarizing) await unsettled(session);
      const rootUser = [...output.messages].reverse().find(m => m.info.role === 'user');
      // After an automatic compaction OpenCode continues the running request with a user message it writes itself (a "Continue"
      // text, or a copy of the request that overflowed), which chat.message never sees. Created after a summary made during the
      // session's current request (ids ascend), it belongs to that request, as do its responses and tool calls (their parentID).
      const summary = output.messages.findLast(m => m.info.role === 'assistant' && m.info.mode === 'compaction' && m.info.summary);
      const current =
        !summarizing && summary && rootUser?.info.id > summary.info.id && !c.lookup(session, rootUser.info.id) && c.lookup(session);
      if (current && !current.parent && summary.info.id > current.turn) c.aliasTurn(session, rootUser.info.id, current);
      const binding = summarizing ? c.require(session) : c.require(session, rootUser?.info.id);
      const n = c.sequence(`model:${session}`);
      // A compaction is admitted like any model request, but nothing is delivered into a copy the model never sees: due reminders
      // stay pending for the conversation's next model input.
      const r = await c.boundary(
        binding,
        { id: `model:${last.info.id}:${n}`, work: 'model', billable: true },
        summarizing
          ? { ...driver, canSteer: () => false }
          : delivering(session, (text, key) => {
              const user = [...output.messages].reverse().find(m => m.info.role === 'user');
              check(user, 'context', 'OpenCode supplied no tail user context for a direct reminder.');
              user.parts.push({
                type: 'text',
                id: `prt_hurryup${key.slice(0, 20)}`,
                sessionID: session,
                messageID: user.info.id,
                text,
                synthetic: true
              });
            })
      );
      // Unknown cost cannot authorize another request.
      if (!r.allow) throw new Error(BLOCKED);
      // Registered as its request's cost from admission, as on OpenCode 2, at the conversation's model as a stand-in: 1.x compacts
      // with it unless a compaction agent names another, which the summary message names (and which prices any estimate).
      if (summarizing) {
        const activity = `compaction:${last.info.id}:${n}`;
        await c.expect(binding, activity, models.get(session), { side: true });
        summaries.set(session, { binding, activity, chars: textSize(output.messages.map(m => m.parts)) });
        return;
      }
      const assistant = assistants.get(session);
      const activity = assistant?.id ?? `unattributed:${last.info.id}:${n}`;
      inputChars.set(activity, textSize(output.messages.map(m => m.parts)));
      await c.expect(binding, activity, assistant ? { provider: assistant.providerID, model: assistant.modelID } : models.get(session));
    },
    event: async ({ event }) => {
      if (event.type === 'message.updated' && event.properties?.info?.id)
        noteMessage(event.properties.info.sessionID, event.properties.info.id);
      if (event.type === 'message.updated' && event.properties.info.role === 'assistant') {
        const info = event.properties.info;
        if (info.mode === 'compaction' && info.summary) {
          // A compaction summary answers a user message OpenCode wrote itself, never seen by chat.message: a side request of the
          // session's running request, counted once complete (its tokens are final). A 'retry' (no price yet under a cost limit)
          // is left out: OpenCode does not update a completed summary again.
          compacting.delete(info.sessionID);
          const entry = claim(info);
          if (entry) {
            if (!info.time.completed) return;
            // Its registered compaction: the usage replaces that activity's estimate. A failed summary, one without usage (OpenCode
            // records what a provider did not report as zero) or one whose usage cannot be priced keeps an estimate from its input,
            // priced at the summary's own model.
            entry.settled = true;
            const t = info.tokens;
            return serial(info.sessionID, async () => {
              if (info.error)
                return void (await c.approximate(entry.binding, {
                  activity: entry.activity,
                  inputTokens: (t?.input ?? 0) + (t?.cache?.read ?? 0) + (t?.cache?.write ?? 0),
                  outputTokens: (t?.output ?? 0) + (t?.reasoning ?? 0),
                  inputChars: entry.chars,
                  served: entry.served
                }));
              if (
                !reportedTokens(t) ||
                (await c.sideUsage(entry.binding, {
                  activity: entry.activity,
                  provider: info.providerID,
                  model: info.modelID,
                  tokens: nativeTokens(t),
                  semantics: exclusiveTokens
                })) !== 'counted'
              )
                await unreported(c, entry.binding, entry.activity, entry.chars, info.id, entry.served);
            });
          }
          const binding = c.lookup(info.sessionID);
          if (!binding || !info.time.completed || !c.tracking(binding)) return;
          return serial(info.sessionID, () =>
            c.sideUsage(binding, {
              activity: info.id,
              provider: info.providerID,
              model: info.modelID,
              tokens: nativeTokens(info.tokens),
              semantics: exclusiveTokens
            })
          );
        }
        if (info.error) aborted.add(info.sessionID);
        else if (!info.time.completed) {
          aborted.delete(info.sessionID);
          if (info.finish === 'stop') {
            const binding = c.lookup(info.sessionID, info.parentID);
            if (binding && binding.turn === c.lookup(info.sessionID)?.turn) await attemptStop(binding, info.id);
          }
        }
        // Remembered before its binding is known: a response to a continuation message is created before the transform binds it.
        if (!info.time.completed && !info.error) return void assistants.set(info.sessionID, info);
        const binding = c.lookup(info.sessionID, info.parentID);
        if (!binding) return;
        return serial(info.sessionID, async () => {
          const activity = info.id;
          const t = info.tokens,
            sizeChars = inputChars.get(activity) ?? 0;
          inputChars.delete(activity);
          // An errored response has no final native usage: estimate from its partial host-stored counts and
          // the model input text this plugin transformed for that request.
          if (info.error)
            return void (await c.approximate(binding, {
              activity,
              inputTokens: (t?.input ?? 0) + (t?.cache?.read ?? 0) + (t?.cache?.write ?? 0),
              outputTokens: (t?.output ?? 0) + (t?.reasoning ?? 0),
              inputChars: sizeChars
            }));
          if (!reportedTokens(t)) return void (await unreported(c, binding, activity, sizeChars, info.id));
          await c.usage(binding, {
            activity,
            revision: 1,
            final: true,
            provider: info.providerID,
            model: info.modelID,
            tokens: nativeTokens(t),
            semantics: exclusiveTokens
          });
        });
      }
      if (event.type === 'session.idle' || event.type === 'session.deleted') {
        const session = event.properties.sessionID ?? event.properties.info?.id,
          binding = session && c.lookup(session);
        if (!binding) return;
        await jobs.get(session);
        await unsettled(session);
        c.confirmStop(binding, `idle:${binding.turn}`);
        if (event.type === 'session.idle' && !aborted.delete(session) && c.lookup(session)?.turn === binding.turn) {
          const attempt = await attemptStop(binding);
          if (!attempt.allowStop) return;
        }
        c.finish(binding, `${event.type}:${binding.turn}`);
      }
    },
    dispose: async () => {
      await Promise.all(jobs.values());
    }
  };
  return hooks;
}
