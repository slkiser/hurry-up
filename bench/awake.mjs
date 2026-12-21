import fs from 'node:fs';
import { spawn } from 'node:child_process';

// A cell measures wall-clock limits, stream walls and watchdogs. If the computer sleeps during a cell, those clocks keep
// running while nothing else does: requests stall until wake, the stream wall and the cell watchdog fire on wake, and the
// cell fails for a reason that is neither the product's nor the provider's (live round 14: macOS idle sleep at 19:40:02 for
// 281 s and at 19:47:37 for 752 s, each in the middle of a provider stream).
//
// holdAwake keeps a macOS run from idle and AC system sleep for as long as this process lives (caffeinate -i -s -w <pid>;
// a closed lid or a forced sleep still sleeps). watchSuspension notices any period the process was not scheduled at all,
// so a cell that slept anyway is reported as suspended, never judged as if it had run.
export const SUSPENSION_GAP_MS = 15000;

export function holdAwake({
  platform = process.platform,
  executable = '/usr/bin/caffeinate',
  pid = process.pid,
  exists = fs.existsSync,
  spawnImpl = spawn
} = {}) {
  if (platform !== 'darwin' || !exists(executable)) return { held: false, release() {} };
  let child;
  try {
    child = spawnImpl(executable, ['-i', '-s', '-w', String(pid)], { stdio: 'ignore' });
  } catch {
    return { held: false, release() {} };
  }
  child.on?.('error', () => {});
  child.unref?.();
  return {
    held: true,
    release() {
      try {
        child.kill();
      } catch {
        /* Already gone: it exits with this process anyway. */
      }
    }
  };
}

export function watchSuspension({
  intervalMs = 1000,
  gapMs = SUSPENSION_GAP_MS,
  now = Date.now,
  setIntervalImpl = setInterval,
  clearIntervalImpl = clearInterval
} = {}) {
  let last = now(),
    count = 0,
    total = 0,
    longest = 0;
  const check = () => {
    const t = now(),
      gap = t - last - intervalMs;
    last = t;
    if (gap >= gapMs) {
      count++;
      total += gap;
      longest = Math.max(longest, gap);
    }
  };
  const timer = setIntervalImpl(check, intervalMs);
  timer?.unref?.();
  return {
    // null when the process ran throughout; otherwise how often and how long it was not scheduled.
    stop() {
      clearIntervalImpl(timer);
      check();
      return count ? { suspensions: count, suspendedMs: total, longestMs: longest } : null;
    }
  };
}

// Setup and evaluation have no running agent whose wall clock could be distorted by a pause.
export async function watchRunSuspension(run, options) {
  const watcher = watchSuspension(options);
  let result, suspended;
  try {
    result = await run();
  } finally {
    suspended = watcher.stop();
  }
  return { result, suspended };
}
