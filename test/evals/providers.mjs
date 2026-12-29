import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { admitNative, createAdmission } from '../../bench/admission.mjs';
import { delegationCalls } from '../../bench/fixture-script.mjs';
import { hook } from '../../integrations/hooks.mjs';
import { limitsHash } from '../../integrations/observations.mjs';
import { checked, predecessor } from '../../integrations/t3-evidence.mjs';
import { clockSnapshot } from '../../src/core.mjs';
import { hash } from '../../src/value.mjs';
import { testClock } from '../product-harness.mjs';
import { limited, prompt, turn } from '../t3-test-helpers.mjs';
import { limit, setup } from './product.mjs';

// Decode only signatures actually recorded by the hook. Unknown errors never become success.
const signatures = new Map([
  [hash('HTTP 503'), 'gateway'],
  [hash('internalServerError high-demand'), 'high-demand'],
  [hash('RESOURCE_EXHAUSTED'), 'quota-exhausted'],
  [hash('responseStreamDisconnected'), 'stream-disconnect'],
  [null, 'success']
]);

async function replay(t, script, { skipParent, disableGuard } = {}) {
  const { dir, db, c } = setup(t);
  const clock = testClock();
  const startMono = clock.clock.mono;
  c.runtime.now = clock.now;
  if (disableGuard) {
    c.install.projectDir = dir;
    writeFileSync(join(dir, '.hurry-up.json'), JSON.stringify({ loopGuard: { enabled: false } }));
  }
  const session = 'session-a';
  turn(db, { text: limit });
  await prompt(c, session, 'p1', limit);
  const root = c.require(session).root;
  const initial = limitsHash(limited(c, session));
  const admission = join(dir, 'admission.json');
  createAdmission(admission, 'claude', 1);
  const call = delegationCalls('f1').claude;
  const child = { name: call.name, args: call.arguments, id: 'c1', participant: hash(root) };
  const first = admitNative(admission, child);
  const classes = [];
  let same = true,
    retained = !!initial,
    allowance = first.total === 1,
    chain = true,
    denied = false;
  const { records } = checked(c);
  for (const [i, step] of script.entries()) {
    const b = c.require(session);
    same &&= b.t3?.run === 'run-' + (i + 1) && b.t3.request === 'run-1' && hash(b.root) === hash(root);
    const replayed = admitNative(admission, { ...child, participant: hash(b.root) });
    allowance &&= replayed.replay === true && admitNative(admission, { ...child, id: 'c2' }).reason === 'CHILD_CEILING';
    if (i) {
      const current = records.read(d => records.running(d, records.thread(d, [session], 'claudeAgent')));
      chain &&= predecessor(current.message, current.run.payload) === 'run-' + i;
    }

    // The same finite script runs with and without the guard. Only a real refusal stops an attempted retry.
    const event = { session_id: session, prompt_id: b.turn, tool_name: 'provider', tool_use_id: 'attempt-' + i };
    const before = await hook(c, { ...event, hook_event_name: 'PreToolUse' });
    denied = before.hookSpecificOutput?.permissionDecision === 'deny';
    if (denied) break;
    await hook(c, { ...event, hook_event_name: step.status === 200 ? 'PostToolUse' : 'PostToolUseFailure', error: step.error });
    const state = limited(c, session);
    retained &&= limitsHash(state) === initial;
    const outcome = state.people[b.agent].outcomes?.at(-1);
    const status = outcome?.tool === event.tool_name ? (signatures.get(outcome.errorSignature) ?? 'unknown') : 'unknown';
    const resume = status === 'quota-exhausted' && step.resetMs > 0;
    classes.push(resume ? 'quota-reset' : status);
    if (status === 'success' || i === script.length - 1) break;
    db.finish(b.t3.run);
    const parent = skipParent && i === 1 ? 'run-1' : b.t3.run;
    const run = 'run-' + (i + 2);
    if (resume) clock.advance(step.resetMs);
    const metadata = resume ? { usageLimitContinuationOfRunId: parent } : { restartContinuationOfRunId: parent };
    turn(db, {
      run,
      ordinal: i + 2,
      text: run,
      createdBy: 'agent',
      creationSource: 'server',
      metadata,
      ...(resume ? { id: 'limit-resume:' + run } : { notification: { source: { kind: 'system' } } })
    });
    await prompt(c, session, run, run);
  }
  const state = c.runtime.receipt(root).state;
  const snapshot = clockSnapshot(state);
  return {
    classes,
    same,
    retained: retained && limitsHash(state) === initial,
    allowance,
    chain,
    elapsed: clock.clock.mono - startMono,
    snapshot,
    denied,
    loopStopped: state.loopStopped
  };
}

export async function continuation(t, script, legacy) {
  const { classes, same, retained, allowance, chain } = await replay(t, script, { skipParent: legacy });
  return {
    classes,
    checks: {
      'root-request': same,
      'limits-hash': retained,
      'child-allowance': allowance,
      predecessors: chain && classes.join() === 'gateway,quota-reset,success'
    }
  };
}

export async function recovery(t, script, legacy) {
  const resumed = await replay(t, script.reset);
  const blocked = await replay(t, script.noReset, { disableGuard: legacy });
  const { snapshot, elapsed } = resumed;
  return {
    classes: [...resumed.classes, ...blocked.classes],
    checks: {
      classification:
        resumed.classes.join() === 'gateway,high-demand,quota-reset,stream-disconnect,success' && blocked.classes[0] === 'quota-exhausted',
      retention: [resumed, blocked].every(run => run.same && run.retained && run.chain),
      'reset-recovery':
        elapsed === 1000 &&
        snapshot.elapsedMs === elapsed &&
        snapshot.timeLeftMs === 600000 - elapsed &&
        snapshot.loopStreak === 0 &&
        resumed.classes.at(-1) === 'success',
      'bounded-stop':
        blocked.denied &&
        blocked.loopStopped === true &&
        blocked.snapshot.status === 'blocked' &&
        blocked.snapshot.loopStreak === 4 &&
        blocked.classes.length === 4 &&
        blocked.classes.every(status => status === 'quota-exhausted')
    }
  };
}
