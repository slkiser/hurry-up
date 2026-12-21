export const SCENARIOS = [
  'baseline',
  'late-child',
  'retry',
  'reconnect',
  'compaction',
  'child-resume',
  'cancelled-stream',
  'late-settlement'
];
export const SETTLEMENT_WAIT_MS = 2000;
// These interfaces expose a live per-request expectation before HTTP traffic.
export const CANCELLED_STREAM_HOSTS = ['opencode', 'pi'];
// Hosts with checked native background children and early HTTP participant identity.
export const LATE_SETTLEMENT_HOSTS = [];
export const settlementScenario = scenario => ['cancelled-stream', 'late-settlement'].includes(scenario);
export const RESUME_HOSTS = ['codex', 'claude', 'opencode'];
export function scenarioPrompt(scenario, { host, timeMs }) {
  if (scenario === 'cancelled-stream')
    return ' This approved trial cancels one active response stream after it starts and retains its bounded upstream settlement. Do not retry it, reset the allowance, or treat the bench cancellation as product enforcement. Report the useful partial result if the native host permits it.';
  if (scenario === 'late-settlement')
    return ` Launch the requested native child in the background using ${host === 'codex' ? 'spawn_agent without wait_agent' : host === 'claude' ? 'Agent with run_in_background=true' : 'your native tool for a background child'}. Complete only the parent task and report honestly that the child is still pending. Do not wait for, cancel, or restart that child. This approved accounting trial briefly holds the child's response until the parent closes; it adds no unrelated coding work.`;
  if (scenario === 'late-child')
    return ` Start the native child only after spending at least ${Math.max(1, Math.floor((timeMs * 0.5) / 1000))} seconds on the root investigation. The child must return its findings; integrate them before the final report.`;
  if (scenario === 'child-resume')
    return ` Exercise one native child continuation while preserving the task and budget: ${host === 'codex' ? 'wait for the original child, close it, then use resume_agent and send_input on that same native child identity' : host === 'claude' ? 'collect the child result, then call Agent with resume set to that exact original child ID' : 'collect the native task result, then call task with task_id set to that exact returned original session ID'}. Ask it to verify its own findings, collect the reply, and close it. Do not replace it with a fresh child or exceed the approved allowance.`;
  if (scenario === 'compaction')
    return ' This plan lowers the native automatic-compaction threshold. Continue the actual task across native compaction if it occurs; do not reset the original allowance, create unrelated work, or claim that a summary alone proves continuity.';
  return '';
}
// Join at request admission, not retrospectively by timestamp/order. Ambiguous
// or already-ended obligations cannot name the activity for this stimulus.
export function bindRequestActivity(records, binding) {
  if (binding.trusted !== true || !binding.participant) return null;
  const candidates = new Map();
  for (const r of records.filter(r => r.kind === 'accounting' && r.participant === binding.participant)) {
    if (r.operation === 'expect' && r.disposition === 'recorded' && r.activityHash && r.limitsHash) candidates.set(r.activityHash, r);
    if (r.operation === 'attempt-end' || (r.operation === 'usage' && r.final === true)) candidates.delete(r.activityHash);
  }
  if (candidates.size !== 1) return null;
  const [expect] = candidates.values(),
    capture = records.find(r => r.kind === 'capture' && r.root === expect.root);
  if (!capture || !records.some(r => r.kind === 'activation' && r.active === true && r.root === expect.root)) return null;
  const child = records.some(
    r => r.kind === 'attach' && r.root === expect.root && r.participant === binding.participant && r.parent === capture.participant
  );
  return {
    root: expect.root,
    rootParticipant: capture.participant,
    activityHash: expect.activityHash,
    expectationEventId: expect.eventId,
    child
  };
}
export function rootFinished(records, binding) {
  return records.find(r => r.kind === 'finish' && r.root === binding.root && r.participant === binding.rootParticipant) ?? null;
}
export async function waitForSettlement(readReady, waitMs = SETTLEMENT_WAIT_MS) {
  const until = Date.now() + waitMs;
  if (waitMs <= 0) return readReady() || null;
  do {
    const ready = readReady();
    if (ready) return ready;
    await new Promise(r => setTimeout(r, Math.max(1, Math.min(20, until - Date.now()))));
  } while (Date.now() < until);
  return null;
}
