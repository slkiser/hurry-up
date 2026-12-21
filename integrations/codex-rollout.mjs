// Pure views over the JSONL rows. Reading, file identity, retry budgets and participant epochs
// belong to the caller. The first session_meta identifies the file even in a fork.
export const rolloutMeta = rows => rows.find(row => row?.type === 'session_meta')?.payload;
export const startsTurn = row => row?.type === 'event_msg' && ['task_started', 'turn_started'].includes(row.payload?.type);
// The turn ids and attribution of a turn's task_started: parent, the turn that started it (turn_attribution.parent_turn_id);
// root, the root thread's turn it descends from (root_turn_id; Codex 0.164.0 and later, in both history modes).
const text = v => (typeof v === 'string' && v ? v : null);
function started(p) {
  const a =
    p.turn_attribution &&
    typeof p.turn_attribution === 'object' &&
    (p.turn_attribution.turn_id === undefined || p.turn_attribution.turn_id === p.turn_id)
      ? p.turn_attribution
      : null;
  return { turn: p.turn_id, parent: text(a?.parent_turn_id), root: text(a?.root_turn_id) ?? text(p.root_turn_id) };
}
// The first native turn identifies the spawn. A fork copies its parent's history, including
// turns and session metadata. The helper's own records begin at a settings snapshot naming
// the helper. Paginated rollouts identify it by ordinal. In legacy files an earlier unnamed
// snapshot makes the boundary ambiguous: 0.147.0 wrote unnamed snapshots and a later
// version may append a named snapshot on resume, after the helper's first turn.
function historyStart(records, at, meta) {
  const thread = meta.id;
  let from = at + 1;
  const ordinal = meta.subagent_history_start_ordinal,
    snapshot = r => r?.type === 'event_msg' && r.payload?.type === 'thread_settings_applied';
  if (
    typeof meta.forked_from_id === 'string' ||
    meta.history_base != null ||
    ordinal != null ||
    records.some((r, i) => i > at && r?.type === 'session_meta')
  ) {
    from =
      ordinal != null
        ? records.findIndex(r => r?.ordinal === ordinal)
        : records.findIndex((r, i) => i > at && snapshot(r) && (r.payload.thread_id === thread || r.payload.thread_id == null));
    if (from < 0 || !snapshot(records[from]) || records[from].payload.thread_id !== thread) return null;
  }
  return from;
}

// An unproven history boundary means that the first native turn is ambiguous. A hook
// naming a specific turn can still identify its last occurrence, as can an own usage record.
export function decodeRollout(records, thread) {
  const at = records.findIndex(r => r?.type === 'session_meta'),
    meta = records[at]?.payload;
  if (!meta || meta.id !== thread) return null;
  const from = historyStart(records, at, meta);
  const turns = [],
    byTurn = new Map();
  let last = null;
  for (let i = from ?? at + 1; i < records.length; i++) {
    const row = records[i],
      p = row?.type === 'event_msg' ? row.payload : null;
    if (p?.type === 'task_started' && text(p.turn_id)) {
      const info = started(p);
      turns.push(info);
      byTurn.set(info.turn, { ...info, ended: false });
      last = { turn: info.turn, ended: false };
    } else if (['task_complete', 'turn_aborted'].includes(p?.type)) {
      const entry = byTurn.get(p.turn_id);
      if (entry) entry.ended = true;
      // An unnamed interrupt ends the latest turn but cannot prove a named turn ended.
      if (last && (p.turn_id ?? last.turn) === last.turn) last.ended = true;
    }
  }
  return {
    meta,
    last,
    ownTurns: from === null ? null : turns,
    turn(id) {
      const info = byTurn.get(id);
      return info ? { ...info, latest: last.turn === id } : null;
    },
    // Accounting also accepts older rollouts without settings snapshots. Start at the
    // first independently attributable turn, retaining earlier totals only as a baseline.
    usage(binding, start) {
      const own = r => r?.type === 'token_usage_record' && r.payload?.thread_id === thread && typeof r.payload.turn_id === 'string';
      let first = 0;
      if (binding.parent && (from === null || from > at + 1 || typeof meta.forked_from_id === 'string')) {
        const mine = new Set(
          [binding.turn, start, ...records.filter(own).map(r => r.payload.turn_id)].filter(t => typeof t === 'string' && t !== 'attached')
        );
        first = records.findIndex(
          (r, i) =>
            i >= (from ?? at + 1) &&
            (startsTurn(r) || ['turn_context', 'token_usage_record'].includes(r?.type)) &&
            mine.has(r.payload?.turn_id)
        );
        if (first < 0) first = records.length;
      }
      const recorded = new Set(),
        starts = [];
      for (let i = first; i < records.length; i++) {
        const r = records[i];
        if (own(r)) recorded.add(r.payload.response_id);
        if (startsTurn(r) && typeof r.payload.turn_id === 'string') starts.push(started(r.payload));
      }
      return { first, recorded, starts };
    }
  };
}
