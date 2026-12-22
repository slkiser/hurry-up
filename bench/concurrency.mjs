#!/usr/bin/env node
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { Controller } from '../integrations/common.mjs';
import { hook } from '../integrations/hooks.mjs';
import { contract } from '../integrations/registry.mjs';
import { HOOK_BUDGET_MS, privateDirectory } from '../src/store.mjs';
import { hash } from '../src/value.mjs';

export const CAPACITY = [1, 4, 16, 32].flatMap(roots => [0, 4].flatMap(helpers => [100, 5000].map(events => ({ roots, helpers, events }))));

// Ready and exit are separate barriers. A failed sibling must not leave a
// process writing after cleanup or make the supervisor wait for a message forever.
export async function withWorkers(file, jobs, run) {
  const workers = [];
  try {
    for (const job of jobs) {
      const child = fork(file, [], { execArgv: [], timeout: 120000, killSignal: 'SIGKILL', stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
      const closed = once(child, 'close');
      const ready = Promise.race([
        once(child, 'message').then(([value]) => value),
        closed.then(() => {
          throw new Error('Worker exited before ready');
        })
      ]);
      workers.push({ child, ready, closed });
      child.send(job);
    }
    await Promise.all(workers.map(w => w.ready));
    return await run(workers);
  } finally {
    for (const { child } of workers) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await Promise.allSettled(workers.flatMap(w => [w.closed, w.ready]));
  }
}

export async function releaseWorkers(workers) {
  const results = workers.map(({ child, closed }) => {
    const messages = [];
    child.on('message', value => messages.push(value));
    return closed.then(([code, signal]) => {
      assert.equal(code, 0, 'Worker exited with ' + (signal ?? code));
      assert.equal(messages.length, 1);
      return messages[0];
    });
  });
  for (const { child } of workers) child.send('start');
  return Promise.all(results);
}

// In each disposable worker, measure from the first busy mkdir to the
// successful retry (or the final busy attempt). A best-effort observation
// can time out without aborting a decision. Count those losses separately.
function lockObserver(c) {
  const mkdir = fs.mkdirSync,
    observe = c.observe.bind(c);
  const diagnostics = join(c.install.runtimeDirectory, 'observation-lock', '.lock');
  const pending = new Map();
  let sample;
  fs.mkdirSync = function (path, ...args) {
    if (!sample || typeof path !== 'string' || !/^\.lock(?:-[0-9a-f]{64})?$/.test(basename(path))) return mkdir(path, ...args);
    const observation = path === diagnostics;
    const previous = pending.get(path);
    try {
      const result = mkdir(path, ...args);
      pending.delete(path);
      return result;
    } catch (error) {
      if (error.code === 'EEXIST') {
        sample[observation ? 'observationRetries' : 'retries']++;
        pending.set(path, performance.now());
      }
      throw error;
    } finally {
      if (previous !== undefined) sample[observation ? 'observationWait' : 'writerWait'] += performance.now() - previous;
    }
  };
  syncBuiltinESMExports();
  c.observe = (...args) => {
    observe(...args);
    if (pending.delete(diagnostics)) sample.observationTimeouts++;
  };
  return () => {
    assert.equal(pending.size, 0, 'A state lock was not acquired');
    sample = { writerWait: 0, observationWait: 0, retries: 0, observationRetries: 0, observationTimeouts: 0 };
    return sample;
  };
}

function controller(directory) {
  const { versions, capabilities } = contract('claude');
  const c = new Controller(
    {
      version: 1,
      installationId: 'capacity',
      host: 'claude',
      hostVersion: versions.at(-1),
      payloadHash: 'fixture',
      directory,
      runtimeDirectory: join(directory, 'runtime'),
      activation: 'both',
      config: {},
      capabilities
    },
    { now: () => ({ wall: 1000, mono: 1000, boot: 'fixture' }), fetcher: async () => assert.fail('unexpected pricing fetch') }
  );
  c.hostLookup = null;
  c.t3Found = null;
  return c;
}

async function measureWorker({ directory, index, samples }) {
  process.env.HURRY_UP_CONFIG_HOME = join(directory, 'config');
  const c = controller(directory),
    session = 'root-' + index,
    observe = lockObserver(c);
  c.require(session, 'turn');
  const start = once(process, 'message');
  process.send('ready');
  await start;
  const timings = [];
  for (let i = 0; i < samples; i++) {
    const locks = observe();
    const at = performance.now();
    const answer = await hook(c, {
      hook_event_name: 'PreToolUse',
      session_id: session,
      prompt_id: 'turn',
      tool_name: 'Read',
      tool_input: {},
      tool_use_id: 'call-' + i
    });
    const ms = performance.now() - at;
    assert.equal(answer.hookSpecificOutput?.hookEventName, 'PreToolUse');
    assert.notEqual(answer.hookSpecificOutput.permissionDecision, 'deny', JSON.stringify(answer));
    timings.push({ ms, ...locks });
  }
  observe(); // Check the last sample's state locks too.
  process.send(timings);
  process.disconnect();
}

export function distribution(values) {
  const sorted = [...values].sort((a, b) => a - b);
  assert.ok(sorted.length && sorted.every(x => Number.isFinite(x) && x >= 0));
  const rank = p => sorted[Math.ceil(p * sorted.length) - 1];
  return { p50: rank(0.5), p95: rank(0.95), p99: rank(0.99), max: sorted.at(-1) };
}

export async function measureCapacity(cell, { samples = 3 } = {}) {
  assert.ok(CAPACITY.some(c => c.roots === cell.roots && c.helpers === cell.helpers && c.events === cell.events));
  assert.ok(Number.isSafeInteger(samples) && samples > 0 && samples <= 10);
  const base = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'hurryup-capacity-'));
  const previous = process.env.HURRY_UP_CONFIG_HOME;
  try {
    const directory = privateDirectory(join(base, 'private'));
    process.env.HURRY_UP_CONFIG_HOME = join(directory, 'config');
    const c = controller(directory),
      store = c.runtime.store,
      bindings = [];
    for (let index = 0; index < cell.roots; index++) {
      const b = c.receive('root-' + index, 'turn', 'HURRY UP 1h');
      bindings.push(b);
      for (let j = 0; j < cell.helpers; j++) c.attach(b, 'child-' + index + '-' + j);
      // Seed the target history size once. Rewriting each prefix would
      // benchmark fixture creation instead of the cost of a warm hook.
      store.transaction(b.root, value => {
        const history = value.state.events;
        for (let i = Object.keys(history).length; i < cell.events; i++) {
          const id = 'seed-' + i;
          history[id] = { fingerprint: hash({ id, agent: b.agent, type: 'boundary', work: 'task', epoch: 0 }), allow: true };
        }
        return { value };
      });
    }
    const jobs = bindings.map((_, index) => ({ directory, index, samples }));
    const result = await withWorkers(import.meta.filename, jobs, async workers => {
      const at = performance.now();
      const timings = (await releaseWorkers(workers)).flat();
      const elapsedMs = performance.now() - at;
      assert.equal(timings.length, samples * cell.roots);
      return {
        ...cell,
        samples: timings.length,
        elapsedMs,
        hooksPerSecond: (timings.length * 1000) / elapsedMs,
        hookMs: distribution(timings.map(t => t.ms)),
        overBudget: timings.filter(t => t.ms >= HOOK_BUDGET_MS).length,
        lockWaitMs: distribution(timings.map(t => t.writerWait + t.observationWait)),
        writerWaitMs: distribution(timings.map(t => t.writerWait)),
        observationWaitMs: distribution(timings.map(t => t.observationWait)),
        retries: timings.reduce((n, t) => n + t.retries, 0),
        observationRetries: timings.reduce((n, t) => n + t.observationRetries, 0),
        observationTimeouts: timings.reduce((n, t) => n + t.observationTimeouts, 0)
      };
    });
    let bytes = 0;
    for (const b of bindings) {
      const receipt = c.runtime.receipt(b.root);
      assert.equal(receipt.runId, b.runId);
      assert.equal(Object.keys(receipt.state.people).length, cell.helpers + 1);
      assert.equal(Object.keys(receipt.state.events).length, cell.events + samples);
      for (let i = 0; i < samples; i++) assert.equal(receipt.state.events['PreToolUse:call-' + i]?.allow, true);
      bytes += fs.statSync(store.path(b.root)).size;
    }
    return { ...result, receiptBytes: bytes };
  } finally {
    if (previous === undefined) delete process.env.HURRY_UP_CONFIG_HOME;
    else process.env.HURRY_UP_CONFIG_HOME = previous;
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  if (process.send) await measureWorker((await once(process, 'message'))[0]);
  else {
    const cells = [];
    for (const cell of CAPACITY) {
      console.error('Measuring', cell);
      cells.push(await measureCapacity(cell));
    }
    console.log(
      JSON.stringify(
        {
          version: 1,
          level: 'offline',
          hookBudgetMs: HOOK_BUDGET_MS,
          inference: false,
          node: process.version,
          platform: process.platform,
          arch: process.arch,
          cells
        },
        null,
        2
      )
    );
  }
}
