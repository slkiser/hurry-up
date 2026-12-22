import { hash } from '../src/value.mjs';
import { canonicalPath } from '../src/config.mjs';
import { firstLine, read } from '../src/intent.mjs';
import { MAX_REQUEST } from '../src/runtime.mjs';

// T3 records the sender thread but no sender run on a local delivery. Bind the run
// at dispatch, and require one unique grant for a message appended after that call.
// Keep the spent grants for retries of the same tool hook and the same delivery.
const TTL = 5 * 60 * 1000,
  CAPACITY = 64;
const key = c => ({ t3Relays: hash(canonicalPath(c.t3().stateDir)) });
const live = (list, now) => (list ?? []).filter(g => g.issuedAt <= now && now < g.expiresAt);
// T3 entity ids are opaque (including compound ids with punctuation).
export const relayId = value => typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\s"\p{Cc}]/u.test(value);
export const directMessage = p => p.scheduledTaskId == null && p.notification == null && p.delegatedCompletion == null;

export function shortcut(text) {
  if (typeof text !== 'string' || text.length > MAX_REQUEST) return null;
  const line = firstLine(text).trim(),
    reading = read(line);
  if (reading.status !== 'active') return null;
  return { line, messageHash: hash(text.replaceAll('\r\n', '\n').trim()), limits: reading.limits };
}

export function authorizeRelay(c, call, { messageHash, limits }, origin) {
  const issuedAt = c.runtime.now().wall;
  return c.t3Store.transaction(key(c), list => {
    const grants = live(list, issuedAt);
    const previous = grants.find(g => g.call === call);
    if (previous)
      return {
        value: grants,
        result:
          previous.messageHash === messageHash &&
          previous.targetThreadId === origin.targetThreadId &&
          previous.senderRunId === origin.senderRunId &&
          previous.senderThreadId === origin.senderThreadId
            ? 'authorized'
            : 'ambiguous'
      };
    if (grants.length >= CAPACITY) return { value: grants, result: 'capacity' };
    grants.push({ ...origin, call, messageHash, limits, issuedAt, expiresAt: issuedAt + TTL });
    return { value: grants, result: 'authorized' };
  });
}

export function relayOutcome(c, { messageHash, limits }, message, row, { senderRunId, launch }) {
  const delivery = hash([message.threadId, message.id]);
  return c.t3Store.transaction(key(c), list => {
    const now = c.runtime.now().wall;
    const grants = list ?? [];
    const candidates = grants.filter(
      g =>
        g.senderThreadId === message.senderThreadId &&
        g.senderRunId === senderRunId &&
        (g.targetThreadId === null ? launch : g.targetThreadId === message.threadId) &&
        g.after < row &&
        g.messageHash === messageHash &&
        hash(g.limits) === hash(limits)
    );
    const matches = live(candidates, now);
    if (!matches.length) return { value: grants, result: candidates.some(g => g.expiresAt <= now) ? 'expired' : 'unverifiable' };
    const prior = matches.find(g => g.delivery === delivery);
    if (prior) return { value: grants, result: 'authorized' };
    const unused = matches.filter(g => !g.delivery);
    // Do not let an ambiguous delivery become unambiguous by waiting out one expiry.
    for (const g of unused) g.delivery = unused.length === 1 ? delivery : 'ambiguous';
    return {
      value: grants,
      result: unused.length === 1 ? 'authorized' : matches.some(g => g.delivery === 'ambiguous') ? 'ambiguous' : 'unverifiable'
    };
  });
}

export const consumeRelay = (...args) => relayOutcome(...args) === 'authorized';
