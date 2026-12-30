import { hash } from '../src/value.mjs';
import { t3Joined, T3_KEPT, T3_ISSUES } from './t3.mjs';

// Both hook protocols apply exactly the same ownership and continuation
// decisions. The host owns input normalization and response serialization.
export async function admitTurn(
  c,
  input,
  session,
  turn,
  t3,
  { notified = false, nativePrompt = input.prompt, issue, received, onRevision } = {}
) {
  const previous = c.lookup(session),
    existing = !input.agent_id ? c.lookup(session, turn) : null,
    historical = Boolean(existing && (!previous || existing.turn !== previous.turn || hash(existing.root) !== hash(previous.root))),
    from = t3?.from;
  const reply = t3?.reply ? `t3:${t3.reply}` : undefined;
  const kept = Boolean(t3?.issue && !notified && c.limiting(session));
  const asked = t3?.kind === 'agent' && (from || (previous && !previous.parent && c.question(previous)));
  let binding;
  if (!historical) {
    if (from && previous && hash(previous.root) !== hash(from.root)) await c.supersede(session, turn);
    if (notified || kept || asked || t3?.kind === 'continue') binding = c.continueRoot(session, turn, from, t3?.t3 ?? null, { kept });
    else if (t3?.kind === 'helper') {
      binding = c.attach(t3.parent, session, turn, { t3: t3.t3 });
      t3Joined(c, input, binding, t3.task);
    } else if (!input.agent_id) await c.supersede(session, turn, reply, t3 ? t3.text : nativePrompt);
  }
  const continued = Boolean(binding);
  const problem = t3?.issue ?? issue;
  binding ??= c.receive(session, turn, t3 ? (t3.text ?? (problem ? nativePrompt : '')) : nativePrompt, {
    received,
    cwd: input.cwd,
    onRevision,
    steer: true,
    userInput: t3 ? t3.kind === 'user' || Boolean(t3.issue && !notified) : !notified && !input.agent_id,
    relayOnly: t3?.relayOnly,
    issue: problem,
    t3: t3?.t3,
    reply,
    from,
    ...(c.install.host === 'codex' && input.agent_id ? { revive: false } : {})
  });
  if (t3?.relay && !issue) await c.armRelay(binding, t3);
  return {
    binding,
    continued,
    notice: kept
      ? t3.issue === T3_ISSUES.incomplete
        ? t3.issue
        : T3_KEPT
      : t3?.relayIssue
        ? `HURRYUP: T3 relay ${t3.relayIssue}. No limit was forwarded.`
        : null
  };
}
