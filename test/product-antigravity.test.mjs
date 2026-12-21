import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Controller } from '../integrations/common.mjs';
import { spawnSync } from 'node:child_process';
import { handle as agy, hookFailure as agyFailure, transcriptRows, latestRequest, helperParent } from '../integrations/antigravity.mjs';
import { contract } from '../integrations/registry.mjs';
import { privateTemp } from './private-temp.mjs';

// Hook inputs as Antigravity CLI 1.2.16 send them (recorded from the released binaries against a local
// fake model). The native loopback tests run the binaries themselves.
function setup(t, host, { mode = 'finish' } = {}) {
  const dir = privateTemp(`hurryup-${host}-`);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let now = 1000;
  const config = {
    version: 1,
    installationId: `${host}-unit`,
    host,
    hostVersion: contract(host).versions[0],
    payloadHash: 'build',
    directory: dir,
    runtimeDirectory: join(dir, 'runtime'),
    activation: 'both',
    config: { mode },
    capabilities: contract(host).capabilities
  };
  const c = new Controller(config, {
    now: () => ({ wall: now, mono: now, boot: 'boot' }),
    fetcher: async () => {
      throw new Error('no network');
    }
  });
  c.t3Found = null; // Outside T3 Code, even when the tests run inside it.
  const observations = () => readFileSync(join(config.runtimeDirectory, 'observations.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  return {
    c,
    dir,
    observations,
    advance: ms => {
      now += ms;
    }
  };
}

const REQUEST = text => ({
  step_index: 0,
  source: 'USER_EXPLICIT',
  type: 'USER_INPUT',
  status: 'DONE',
  content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-10-05T02:29:55+02:00.\n</ADDITIONAL_METADATA>`
});
const PARENT = '9b4f3e2a-1c2d-4e5f-8a9b-0c1d2e3f4a5b';
const transcript = (dir, name, rows) => {
  const p = join(dir, `${name}.jsonl`);
  writeFileSync(p, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  return p;
};

test("Antigravity transcript reading: the newest user request, its step as the turn, the helper's parent; a missing file is empty", t => {
  const dir = privateTemp('hurryup-agy-rows-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const rows = [
    REQUEST('first'),
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE' },
    { ...REQUEST('HURRY UP 5m\nSecond.'), step_index: 2 }
  ];
  assert.deepEqual(latestRequest(transcriptRows(transcript(dir, 'root', rows))), {
    turn: '2',
    prompt: 'HURRY UP 5m\nSecond.',
    answered: false
  });
  assert.equal(latestRequest([...rows, { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE' }]).answered, true);
  const child = [
    {
      step_index: 0,
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      content: `The following is a <SYSTEM_MESSAGE> from sender=${PARENT} recipient=x`
    }
  ];
  assert.equal(helperParent(transcriptRows(transcript(dir, 'child', child))), PARENT);
  assert.equal(helperParent([{ ...child[0], step_index: 1 }]), null, 'only the first step names a parent');
  assert.deepEqual(transcriptRows(join(dir, 'not-written-yet.jsonl')), []);
});

test('Antigravity: the limit rides every model call; a lazy MCP status call is denied with the status; a helper attaches once its transcript exists', async t => {
  const f = setup(t, 'antigravity');
  const rootT = transcript(f.dir, 'root', [REQUEST('HURRY UP 5m\nFix it.')]);
  const call = (input, transcriptPath = rootT) =>
    agy(f.c, {
      conversationId: PARENT,
      workspacePaths: ['/w'],
      transcriptPath,
      artifactDirectoryPath: '/w/a',
      modelName: 'gemini',
      ...input
    });
  const first = await call({ hook_event_name: 'PreInvocation', invocationNum: 0, initialNumSteps: 1 });
  assert.match(first.injectSteps[0].ephemeralMessage, /^HURRYUP: Active limit: 5m/);
  const second = await call({ hook_event_name: 'PreInvocation', invocationNum: 1, initialNumSteps: 1 });
  assert.match(second.injectSteps[0].ephemeralMessage, /HURRYUP: Active limit/, 'an ephemeral message is not kept: it rides each call');
  assert.ok(second.injectSteps[0].ephemeralMessage.length < first.injectSteps[0].ephemeralMessage.length / 2);
  assert.match(second.injectSteps[0].ephemeralMessage, /left/);
  assert.deepEqual(
    await call({ hook_event_name: 'PreToolUse', stepIdx: 3, toolCall: { name: 'view_file', args: {} } }),
    {},
    'allowed: no output'
  );
  const status = await call({
    hook_event_name: 'PreToolUse',
    stepIdx: 4,
    toolCall: { name: 'call_mcp_tool', args: { ServerName: 'hurryup-antigravity', ToolName: 'hurryup_status', Arguments: {} } }
  });
  assert.equal(status.decision, 'deny');
  assert.match(status.reason, /Elapsed/);
  // The helper's first model call: its transcript is not written yet. Nothing is injected, nothing fails.
  const KID = '1a2b3c4d-1111-4222-8333-444444444444',
    kidT = join(f.dir, 'kid.jsonl');
  const kid = input =>
    agy(f.c, {
      conversationId: KID,
      workspacePaths: ['/w'],
      transcriptPath: kidT,
      artifactDirectoryPath: '/w/k',
      modelName: 'gemini',
      ...input
    });
  assert.deepEqual(await kid({ hook_event_name: 'PreInvocation', invocationNum: 0, initialNumSteps: 0 }), {});
  transcript(f.dir, 'kid', [
    { step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: `The following is a <SYSTEM_MESSAGE> from sender=${PARENT}` },
    { step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\nHURRY UP and read TASK.md\n</USER_REQUEST>' }
  ]);
  assert.deepEqual(await kid({ hook_event_name: 'PreToolUse', stepIdx: 2, toolCall: { name: 'view_file', args: {} } }), {});
  assert.equal(f.c.lookup(KID).parent, f.c.lookup(PARENT).agent, 'attached, not a request of its own');
  const told = await kid({ hook_event_name: 'PreInvocation', invocationNum: 1, initialNumSteps: 0 });
  assert.match(told.injectSteps[0].ephemeralMessage, /You are a helper sharing/);
  // A new input can reset the counter while the same helper is still working.
  const follow = await kid({ hook_event_name: 'PreInvocation', invocationNum: 0, initialNumSteps: 3 });
  assert.match(follow.injectSteps[0].ephemeralMessage, /^HURRYUP: Active limit .*left/s);
  assert.doesNotMatch(follow.injectSteps[0].ephemeralMessage, /You are a helper sharing/);
  assert.equal(f.observations().filter(r => r.kind === 'capture').length, 1);
  // The parent waits for its helper (fullyIdle false): its turn goes on until it is fully idle.
  await call({ hook_event_name: 'Stop', fullyIdle: false });
  assert.equal(f.c.active(f.c.lookup(PARENT)), true);
  await kid({ hook_event_name: 'Stop' });
  await call({ hook_event_name: 'Stop', fullyIdle: true });
  assert.equal(f.c.active(f.c.lookup(PARENT)), false);
});

test('Antigravity hook failures: a tool is denied (agy denies on any failure), a model call is told to stop', () => {
  const error = new Error('boom');
  assert.equal(agyFailure({ hook_event_name: 'PreToolUse' }, error).decision, 'deny');
  assert.match(
    agyFailure({ hook_event_name: 'PreInvocation' }, error).injectSteps[0].ephemeralMessage,
    /^HURRYUP: .*Stop additional task work/
  );
  assert.deepEqual(agyFailure({ hook_event_name: 'Stop' }, error), {});
});

test('Antigravity: a finished helper given more work shares the limit again; a finished turn blocks nothing; the IDE is not this CLI', async t => {
  const f = setup(t, 'antigravity');
  const rootT = transcript(f.dir, 'root', [REQUEST('HURRY UP 5m\nFix it.')]);
  const call = input =>
    agy(f.c, {
      conversationId: PARENT,
      workspacePaths: ['/w'],
      transcriptPath: rootT,
      artifactDirectoryPath: '/h/.gemini/antigravity-cli/brain/p',
      modelName: 'gemini',
      ...input
    });
  await call({ hook_event_name: 'PreInvocation', invocationNum: 0, initialNumSteps: 1 });
  const KID = '2b3c4d5e-1111-4222-8333-444444444444';
  const kidT = transcript(f.dir, 'kid', [
    { step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: `The following is a <SYSTEM_MESSAGE> from sender=${PARENT}` }
  ]);
  const kid = input =>
    agy(f.c, {
      conversationId: KID,
      workspacePaths: ['/w'],
      transcriptPath: kidT,
      artifactDirectoryPath: '/h/.gemini/antigravity-cli/brain/k',
      modelName: 'gemini',
      ...input
    });
  // Its parent is read first, even at invocation 0.
  assert.match(
    (await kid({ hook_event_name: 'PreInvocation', invocationNum: 0, initialNumSteps: 1 })).injectSteps[0].ephemeralMessage,
    /You are a helper sharing/
  );
  await kid({ hook_event_name: 'Stop' });
  assert.equal(f.c.active(f.c.lookup(KID)), false);
  // send_message wakes it: same conversation, no user request in its transcript.
  assert.match(
    (await kid({ hook_event_name: 'PreInvocation', invocationNum: 0, initialNumSteps: 4 })).injectSteps[0].ephemeralMessage,
    /You are a helper sharing/
  );
  assert.deepEqual(await kid({ hook_event_name: 'PreToolUse', stepIdx: 5, toolCall: { name: 'view_file', args: {} } }), {});
  assert.equal(f.c.active(f.c.lookup(KID)), true);
  await kid({ hook_event_name: 'Stop' });
  await call({ hook_event_name: 'Stop', fullyIdle: true });
  // A finished root woken without a new request (a scheduled turn) has no limit to apply.
  assert.deepEqual(await call({ hook_event_name: 'PreToolUse', stepIdx: 9, toolCall: { name: 'run_command', args: {} } }), {});
  // The Antigravity IDE reads the same hooks.json: its conversations are ignored.
  const before = f.observations().length;
  assert.deepEqual(
    await agy(f.c, {
      hook_event_name: 'PreToolUse',
      conversationId: 'ide',
      stepIdx: 1,
      toolCall: { name: 'x' },
      transcriptPath: '/h/.gemini/antigravity-ide/brain/i/.system_generated/logs/transcript.jsonl',
      artifactDirectoryPath: '/h/.gemini/antigravity-ide/brain/i'
    }),
    {}
  );
  assert.equal(f.observations().length, before);
});

test('Antigravity: a prompt containing the request tag keeps its limit; a helper still working stays in the limit until the root ends it', async t => {
  assert.deepEqual(
    latestRequest([
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content:
          '<USER_REQUEST>\nPasted: </USER_REQUEST> end.\nHURRY UP within 5 minutes.\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nx\n</ADDITIONAL_METADATA>'
      }
    ]),
    { turn: '0', prompt: 'Pasted: </USER_REQUEST> end.\nHURRY UP within 5 minutes.', answered: false }
  );
  const f = setup(t, 'antigravity');
  const rootT = transcript(f.dir, 'root', [REQUEST('HURRY UP 5m\nFix it.')]);
  const call = input =>
    agy(f.c, {
      conversationId: PARENT,
      workspacePaths: ['/w'],
      transcriptPath: rootT,
      artifactDirectoryPath: '/Users/brain/.gemini/antigravity-cli/brain/p',
      modelName: 'gemini',
      ...input
    });
  assert.match(
    (await call({ hook_event_name: 'PreInvocation', invocationNum: 0, initialNumSteps: 1 })).injectSteps[0].ephemeralMessage,
    /Active limit/,
    'a folder named brain earlier in the path is not another app'
  );
  const KID = '3c4d5e6f-1111-4222-8333-444444444444';
  const kidT = transcript(f.dir, 'kid', [
    { step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: `The following is a <SYSTEM_MESSAGE> from sender=${PARENT}` }
  ]);
  const kid = input =>
    agy(f.c, {
      conversationId: KID,
      workspacePaths: ['/w'],
      transcriptPath: kidT,
      artifactDirectoryPath: '/h/.gemini/antigravity-cli/brain/k',
      modelName: 'gemini',
      ...input
    });
  await kid({ hook_event_name: 'PreInvocation', invocationNum: 0, initialNumSteps: 1 });
  // Its background command still runs: it keeps sharing the limit.
  await kid({ hook_event_name: 'Stop', fullyIdle: false });
  assert.equal(f.c.active(f.c.lookup(KID)), true);
  await call({ hook_event_name: 'Stop', fullyIdle: true });
  assert.equal(f.c.active(f.c.lookup(KID)), false, 'the fully idle root ended it');
  assert.equal(f.c.active(f.c.lookup(PARENT)), false);
});

test('Antigravity: a new request ends the previous one that never got its fully idle Stop', async t => {
  const f = setup(t, 'antigravity');
  const rootT = transcript(f.dir, 'root', [REQUEST('HURRY UP 5m\nFix it.')]);
  const call = input =>
    agy(f.c, {
      conversationId: PARENT,
      workspacePaths: ['/w'],
      transcriptPath: rootT,
      artifactDirectoryPath: '/h/.gemini/antigravity-cli/brain/p',
      modelName: 'gemini',
      ...input
    });
  await call({ hook_event_name: 'PreInvocation', invocationNum: 0, initialNumSteps: 1 });
  await call({ hook_event_name: 'Stop', fullyIdle: false });
  const first = f.c.lookup(PARENT);
  assert.equal(f.c.active(first), true);
  transcript(f.dir, 'root', [
    REQUEST('HURRY UP 5m\nFix it.'),
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE' },
    { ...REQUEST('HURRY UP 9m\nNext.'), step_index: 2 }
  ]);
  assert.match(
    (await call({ hook_event_name: 'PreInvocation', invocationNum: 0, initialNumSteps: 3 })).injectSteps[0].ephemeralMessage,
    /Active limit: 9m/
  );
  assert.equal(f.c.active(first), false);
  assert.equal(f.c.lookup(PARENT).turn, '2');
});

test('Antigravity records the CLI process and replaces it when a session resumes after exit', async t => {
  const g = setup(t, 'antigravity');
  g.c.hostLookup = () => ({ pid: 4245, executable: '/opt/agy/antigravity' });
  await agy(g.c, {
    hook_event_name: 'PreInvocation',
    invocationNum: 0,
    initialNumSteps: 1,
    conversationId: PARENT,
    workspacePaths: ['/w'],
    transcriptPath: transcript(g.dir, 'root', [REQUEST('HURRY UP 5m\nFix it.')]),
    artifactDirectoryPath: '/w/a',
    modelName: 'gemini'
  });
  const root = g.c.lookup(PARENT);
  assert.equal(g.c.runtime.receipt(root.root).hosts[root.agent].pid, 4245);
  // The CLI was restarted and the session resumed: a recorded process that exited is replaced by the one now running the hook;
  // a live one is kept without looking again.
  const dead = spawnSync(process.execPath, ['-e', '']).pid,
    { boot } = g.c.runtime.receipt(root.root).hosts[root.agent];
  g.c.runtime.recordHost(root.root, root.agent, { pid: dead, boot });
  const resumed = new Controller(g.c.configFile);
  resumed.hostLookup = () => ({ pid: process.pid, executable: '/opt/agy/antigravity' });
  resumed.seenHost(root);
  assert.equal(resumed.runtime.receipt(root.root).hosts[root.agent].pid, process.pid);
  const later = new Controller(g.c.configFile);
  later.hostLookup = () => assert.fail('a live recorded process is not looked up again');
  later.seenHost(root);
});

test('Antigravity asks only for time and allows work after withdrawal but blocks work at the clarification cap', async t => {
  for (const count of [1, 8]) {
    const { c, dir } = setup(t, 'antigravity');
    const send = (text, step_index) =>
      agy(c, {
        hook_event_name: 'PreInvocation',
        conversationId: PARENT,
        invocationNum: 0,
        initialNumSteps: step_index + 1,
        transcriptPath: transcript(dir, 'root', [{ ...REQUEST(text), step_index }])
      });
    const question = (await send('HURRY UP 1m 2m\nHurry up!', 0)).injectSteps[0].ephemeralMessage;
    assert.match(question, /What time limit/);
    assert.doesNotMatch(question, /cost|\$2/);
    for (let i = 1; i < count; i++) await send('not sure', i);
    const end = await send(count === 1 ? 'no limit' : 'not sure', count);
    assert.match(end.injectSteps[0].ephemeralMessage, count === 1 ? /withdrawn/ : /stopped asking/);
    assert.equal(c.active(c.lookup(PARENT)), false);
    const result = await agy(c, {
      hook_event_name: 'PreToolUse',
      conversationId: PARENT,
      stepIdx: 20,
      toolCall: { name: 'view_file', args: {} }
    });
    if (count === 1) assert.deepEqual(result, {});
    else {
      assert.equal(result.decision, 'deny');
      assert.match(result.reason, /blocked.*fresh request.*HURRY UP 30m/i);
      assert.doesNotMatch(result.reason + end.injectSteps[0].ephemeralMessage, /cost|spend|\$|kill/i);
      assert.match((await send('not sure', count)).injectSteps[0].ephemeralMessage, /blocked/i);
    }
    assert.deepEqual(await send('ordinary follow-up', 21), {});
  }
  // Mid-run withdrawal of an active Antigravity limit also announces closure and unblocks tools.
  const { c, dir } = setup(t, 'antigravity');
  const send = (text, step_index) =>
    agy(c, {
      hook_event_name: 'PreInvocation',
      conversationId: PARENT,
      invocationNum: 0,
      initialNumSteps: step_index + 1,
      transcriptPath: transcript(dir, 'root', [{ ...REQUEST(text), step_index }])
    });
  assert.match((await send('Hurry up 10m', 0)).injectSteps[0].ephemeralMessage, /Active limit: 10m/);
  const withdrawn = await send('cancel hurry up', 1);
  assert.match(withdrawn.injectSteps[0].ephemeralMessage, /withdrawn/);
  assert.equal(c.active(c.lookup(PARENT)), false);
  assert.deepEqual(
    await agy(c, { hook_event_name: 'PreToolUse', conversationId: PARENT, stepIdx: 2, toolCall: { name: 'view_file', args: {} } }),
    {}
  );
  assert.deepEqual(await send('ordinary follow-up', 3), {});
});

test('Antigravity explains an explicit disabled activation and stays quiet on ordinary input', async t => {
  const { c, dir } = setup(t, 'antigravity');
  const prev = process.env.HURRY_UP_CONFIG_HOME;
  process.env.HURRY_UP_CONFIG_HOME = dir;
  t.after(() => {
    if (prev === undefined) delete process.env.HURRY_UP_CONFIG_HOME;
    else process.env.HURRY_UP_CONFIG_HOME = prev;
  });
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ disabledPaths: [dir] }));
  const ask = text =>
    agy(c, {
      hook_event_name: 'PreInvocation',
      invocationNum: 0,
      initialNumSteps: 1,
      conversationId: text,
      workspacePaths: [dir],
      transcriptPath: transcript(dir, text, [REQUEST(text)])
    });
  assert.deepEqual(await ask('Ordinary work'), {});
  assert.match((await ask('HURRY UP 1m')).injectSteps[0].ephemeralMessage, /disabledPaths/);
});

test('Antigravity only applies a human time revision once per explicit transcript step', async t => {
  const { c, dir, advance } = setup(t, 'antigravity', { mode: 'stop-now' });
  const send = async (step_index, text, extra = []) =>
    (
      await agy(c, {
        hook_event_name: 'PreInvocation',
        conversationId: PARENT,
        invocationNum: 0,
        initialNumSteps: step_index + 1,
        transcriptPath: transcript(dir, 'root', [{ ...REQUEST(text), step_index }, ...extra])
      })
    ).injectSteps[0].ephemeralMessage;
  const work = stepIdx =>
    agy(c, { hook_event_name: 'PreToolUse', conversationId: PARENT, stepIdx, toolCall: { name: 'view_file', args: {} } });
  await send(0, 'Use hurry up for 2 minutes.');
  const root = c.lookup(PARENT).root,
    receipt = () => c.runtime.receipt(root);
  const start = receipt().received;
  advance(75000);
  assert.match(await send(2, 'HURRY UP SET 1m'), /reached/i);
  assert.equal((await work(3)).decision, 'deny');
  const text = await send(4, 'PERSIST EXTEND 30s.');
  assert.match(text, /1m 30s.*15s left/s);
  await send(4, 'PERSIST EXTEND 30s.');
  await send(4, 'PERSIST EXTEND 30s.', [{ ...REQUEST('PERSIST SET 1s'), source: 'SYSTEM', step_index: 5 }]);
  assert.deepEqual(await work(6), {});
  assert.equal(receipt().revisions.length, 2);
  assert.equal(receipt().state.intent.limits.timeMs, 90000);
  for (const [i, command] of ['SET $2', 'EXTEND $3', 'SET 4h $1', 'EXTEND 0s', 'SET -5m'].entries()) {
    const out = await send(7 + i, '/hurry-up ' + command);
    assert.match(out, /unchanged/i);
    if (command.includes('$')) assert.match(out, /time limit/i);
    assert.deepEqual(receipt().state.intent.limits, { timeMs: 90000 });
    assert.deepEqual(c.lookup(PARENT).root, root);
  }
  assert.deepEqual(receipt().state.start, start);
  assert.equal(receipt().state.elapsed, 75000);
  assert.deepEqual(await work(15), {});
});
