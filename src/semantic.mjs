import { describeLimit } from './intent.mjs';
import { PRICE_UNAVAILABLE, clockSnapshot, formatClock, pricingRemedy } from './core.mjs';

export const CONTROL_NAME = 'hurryup_control',
  CLOCK_NAME = 'hurryup_clock',
  STATUS_NAME = 'hurryup_status';
export const CLOCK_DESCRIPTION =
  'Check elapsed time, remaining time, wrap-up reserve and estimated cost for the current active Hurry Up request.';
// Hurry Up reads limits at receipt. Older sessions can still call hurryup_control, a no-op with CONTROL_DEPRECATED.
// Hosts with a static tool list still show the status tool when nothing is active, so its description says when to call it.
// None carries the HURRYUP: prefix of product guidance.
export const CONTROL_DESCRIPTION =
  "Deprecated and has no effect: Hurry Up reads the user's limits itself. Do not call. If the announced limit is not what the user meant, ask the user.";
export const STATUS_DESCRIPTION =
  'Only call while the latest user request has an active Hurry Up budget; a budget of an earlier request is closed. Read its requested limits and overages.';
export const INACTIVE_TOOL_TEXT =
  'Hurry Up is not active for this request: nothing to report, and nothing changed. A budget from an earlier request is closed. Continue the task normally; call hurryup_status only when HURRYUP guidance for the latest user request announces an active limit.';
export const CONTROL_DEPRECATED = 'Hurry Up reads limits itself; ask the user if the announced limit is wrong. This call changed nothing.';
export const CONTROL_SCHEMA = { type: 'object', additionalProperties: true, properties: {}, description: CONTROL_DESCRIPTION };

const MODE_TEXT = {
  finish: 'nudge (after the limit you are reminded to wrap up: finish the current useful work, start nothing new, and report)',
  'stop-now': 'stop-and-report (after the limit task work is refused: reply with your report)',
  immediate: 'kill (the run and its helpers are cancelled at the limit)'
};
// The announcement of a request closed at the clarification cap (runtime.mjs clarify): no reply answered its question.
const capped = example =>
  `HURRYUP: Hurry Up stopped asking after eight unclear replies. Task work is blocked. Send a fresh request with ${example} on line one and the task below. For ordinary work, start a new request without a limit or send HURRY UP OFF yourself in the main conversation to unblock the current request.`;
export const CLOSED_TEXT = capped('HURRY UP 30m or PERSIST 30m $2');
export const closedText = (receipt, capabilities = receipt.state.capabilities) =>
  receipt.state.capabilities.usage && capabilities.usage ? CLOSED_TEXT : capped('HURRY UP 30m');
export function revisionText(receipt) {
  const last = receipt.revisions?.at(-1);
  if (!last || receipt.closed) return '';
  const result = last.reason ? `Limit unchanged. ${last.reason}` : `${last.action} applied. Updated totals and remaining allowance`;
  return `HURRYUP: ${result}\n${formatClock(receipt.state)}`;
}
/** The one announcement of a receipt's reading. It states what Hurry Up enforces; the model cannot change it. */
export function announce(receipt, { now, cliOnly = false, statusBinding = false, child = false, capabilities } = {}) {
  const r = receipt.reading,
    s = receipt.state;
  if (!s || r.status === 'inactive')
    return receipt.activationRequested && receipt.disabledReason ? 'HURRYUP: ' + receipt.disabledReason : '';
  const hostNote = receipt.hostNote !== receipt.configNote ? receipt.hostNote : null;
  const configNote = receipt.configNote ? ' Settings warning: ' + receipt.configNote + '.' : '';
  if (receipt.closed?.reason === 'user-withdrawn')
    return 'HURRYUP: The user has withdrawn the Hurry Up limit. Continue the task normally; do not call hurryup_status.';
  if (receipt.closed?.reason === 'recovered') return '';
  if (receipt.closed) return closedText(receipt, capabilities);
  if (receipt.hostIssue)
    return `HURRYUP: ${hostNote ? `Hurry Up has not been tested with ${hostNote}. ` : ''}Blocked until resolved: ${receipt.hostIssue}${configNote}`;
  const ago = now ? Math.max(0, Math.round((now.wall - receipt.received.wall) / 1000)) : 0;
  if (child)
    return `HURRYUP: You are a helper sharing the user's Hurry Up limit from your first moment${receipt.awaiting ? ' (the root is waiting for the user; do no task work)' : ''}. Do not reset it. Return useful results to your parent.`;
  if (receipt.awaiting)
    return `HURRYUP: Waiting for the user. Do not start task work or delegation. Ask exactly: "${s.intent.questions[0]}" The clock is already running (started at receipt, ${ago}s ago).`;
  const l = s.intent.limits,
    names = [...(l.timeMs !== undefined ? ['time'] : []), ...(l.cost !== undefined ? ['cost'] : []), ...(l.quota ? ['quota'] : [])];
  const parts = names.map(
    n =>
      `${s.intent.strictness?.[n] === 'approximate' ? 'about ' : ''}${describeLimit(n, n === 'time' ? l.timeMs : l[n])}${s.intent.strictness?.[n] === 'hard' ? ' (hard ceiling requested)' : ''}`
  );
  const all = Array.isArray(s.intent.rule?.all) && names.length > 1;
  const limit =
    names.length < 2 ? parts[0] : all ? `${parts.join(' and ')}, only once both are reached` : `${parts.join(' or ')}, whichever first`;
  const reserved = reserveText(s);
  const floor =
    (s.intent.persistent ? ` Persistent target: keep checking and improving until ${reserved ? 'wrap-up' : 'the limit'}.` : '') +
    (reserved ? ` Reserve ${reserved} for wrap-up.` : '');
  const blocked = s.issues.filter(issue => issue !== PRICE_UNAVAILABLE);
  const status = cliOnly
    ? 'Run hurry-up clock or hurry-up status --current (use node ~/.hurry-up/bin/hurry-up.mjs in place of hurry-up when the CLI is off PATH)'
    : `Call hurryup_status${statusBinding ? ` with binding ${receipt.binding}` : ''}`;
  const revised = revisionText(receipt);
  return `HURRYUP: Active limit: ${limit} (clock started at receipt, ${ago}s ago).${floor}${s.intent.approximate ? ' Approximate wording is a label only; the stated number is enforced.' : ''}${s.issues.includes(PRICE_UNAVAILABLE) ? ' ' + pricingRemedy(s.pricingFailure) : ''} Mode: ${MODE_TEXT[s.intent.mode]}. Helpers share it. If this is not what the user meant, ask the user before starting; you cannot change the limit yourself. ${status} to check remaining allowance.${configNote}${hostNote ? ` Hurry Up has not been tested with ${hostNote}${blocked.length ? '.' : ' and enforces this limit anyway.'}` : ''}${blocked.length ? ` Blocked until resolved: ${blocked.join(' ')}` : ''}${revised ? '\n' + revised : ''}`;
}

export function reserveText(state) {
  const { wrapUpReserveMs, wrapUpReserveCost } = clockSnapshot(state);
  const parts = [];
  if (wrapUpReserveMs) parts.push(describeLimit('time', wrapUpReserveMs));
  if (wrapUpReserveCost && wrapUpReserveCost !== '0') parts.push(describeLimit('cost', wrapUpReserveCost));
  return parts.join(' or ');
}
