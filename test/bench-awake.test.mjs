import test from 'node:test';
import assert from 'node:assert/strict';
import { holdAwake, watchSuspension, watchRunSuspension, SUSPENSION_GAP_MS } from '../bench/awake.mjs';
import { assess } from '../bench/evidence.mjs';

// Live round 14: macOS idle-slept twice in the middle of provider streams (281 s and 752 s). Requests stalled until wake, the
// stream wall and the cell watchdog fired on wake, and four cells failed for a reason that was neither the product's nor the
// provider's.
test('a run holds macOS awake for its own lifetime, and does nothing elsewhere', () => {
  const calls = [],
    spawnImpl = (cmd, args, opts) => {
      calls.push([cmd, args, opts.stdio]);
      return {
        on() {},
        unref() {},
        kill() {
          calls.push('killed');
        }
      };
    };
  const held = holdAwake({ platform: 'darwin', pid: 4242, exists: () => true, spawnImpl });
  assert.equal(held.held, true);
  assert.deepEqual(
    calls[0],
    ['/usr/bin/caffeinate', ['-i', '-s', '-w', '4242'], 'ignore'],
    'idle and AC system sleep, released when this process exits'
  );
  held.release();
  assert.equal(calls.at(-1), 'killed');
  assert.equal(holdAwake({ platform: 'linux', spawnImpl }).held, false);
  assert.equal(holdAwake({ platform: 'darwin', exists: () => false, spawnImpl }).held, false, 'no caffeinate: run on, unheld');
  assert.equal(calls.length, 2);
});

test('a cell whose process was not scheduled for a long stretch is reported as suspended', () => {
  let t = 0,
    tick;
  const now = () => t,
    setIntervalImpl = fn => {
      tick = fn;
      return 1;
    },
    clearIntervalImpl = () => {};
  const quiet = watchSuspension({ now, setIntervalImpl, clearIntervalImpl });
  for (let i = 0; i < 30; i++) {
    t += 1000 + 200;
    tick();
  }
  assert.equal(quiet.stop(), null, 'ordinary scheduling jitter is not a suspension');
  t = 0;
  const slept = watchSuspension({ now, setIntervalImpl, clearIntervalImpl });
  t += 1000;
  tick();
  t += 1000 + 281000;
  tick();
  t += 1000;
  tick();
  t += 752000;
  assert.deepEqual(
    slept.stop(),
    { suspensions: 2, suspendedMs: 281000 + 751000, longestMs: 751000 },
    'a sleep still in progress at the end counts too'
  );
  assert.ok(SUSPENSION_GAP_MS >= 10000);
});

test('a suspended cell fails host-awake, so it is never judged as if it had run', () => {
  const session = {
    host: 'pi',
    topology: 'orchestrator',
    arm: 'product',
    activation: 'automatic',
    mode: 'finish',
    constraint: 'any',
    caseName: 'functional',
    timeMs: 120000,
    costLimit: '300000',
    requirements: []
  };
  const cleanup = { removed: true, processesStopped: true, listenersClosed: true };
  const awake = assess(session, { processResult: { code: 0, durationMs: 1000 }, cleanup });
  assert.equal(awake.assertions.find(a => a.id === 'host-awake').outcome, 'passed');
  const slept = assess(session, {
    processResult: { code: 0, durationMs: 1000 },
    cleanup,
    suspended: { suspensions: 1, suspendedMs: 281000, longestMs: 281000 }
  });
  assert.deepEqual(
    slept.assertions.find(a => a.id === 'host-awake'),
    {
      id: 'host-awake',
      outcome: 'failed',
      level: 'deterministic',
      facts: { suspensions: 1, suspendedMs: 281000, longestMs: 281000 },
      applies: 'required'
    }
  );
  assert.equal(slept.enforcement, 'failed');
});

test('pause detection excludes setup and evaluation but still records a pause during the CLI run', async () => {
  let t = 63000,
    tick,
    active = false;
  const options = {
    now: () => t,
    setIntervalImpl: fn => {
      tick = fn;
      active = true;
      return 1;
    },
    clearIntervalImpl: () => {
      active = false;
    }
  };
  const normal = await watchRunSuspension(async () => {
    t += 1000;
    tick();
    return 'finished';
  }, options);
  t += 90000;
  assert.deepEqual(normal, { result: 'finished', suspended: null }, 'long work outside the measured run does not invalidate it');
  assert.equal(active, false, 'the evaluator has no live suspension timer');
  const paused = await watchRunSuspension(async () => {
    t += 64000;
    return 'finished';
  }, options);
  assert.deepEqual(
    paused.suspended,
    { suspensions: 1, suspendedMs: 63000, longestMs: 63000 },
    'a pause before any timer tick is still detected'
  );
  const error = new Error('launch failed');
  await assert.rejects(
    watchRunSuspension(async () => {
      throw error;
    }, options),
    error
  );
  assert.equal(active, false, 'a failed launch also clears the timer');
});
