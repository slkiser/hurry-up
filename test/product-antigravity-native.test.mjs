import { pinnedCLI } from './pinned-cli.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync, mkdirSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { userInfo } from 'node:os';
import { spawn } from 'node:child_process';
import { install, uninstall, status } from '../installer/lifecycle.mjs';
import { contract } from '../integrations/registry.mjs';
import { fakeGemini, toolNames, functionResponses } from './fixtures/fake-gemini.mjs';
import { privateTemp } from './private-temp.mjs';

// Each checked release of Antigravity CLI (isolated bench copies under .bench-local) against a local scripted Gemini-API model,
// kernel-confined to loopback (macOS sandbox-exec), with HOME a private temp directory. No network, no provider, no Google
// account: settings.json selects modelProvider gemini and GOOGLE_GEMINI_BASE_URL points at the fake. Hurry Up's hooks
// (~/.gemini/config/hooks.json) and MCP server (~/.gemini/config/mcp_config.json) load exactly as for a user.
async function session(t, AGY, prompt, script, { preInvocation, mcp = false } = {}) {
  const dir = privateTemp('hurryup-agy-native-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const work = join(dir, 'work');
  mkdirSync(work);
  writeFileSync(join(work, 'TASK.md'), 'TASKMARK: the fixture task file.\n');
  const env = { PATH: process.env.PATH, HOME: dir, TERM: 'dumb', HURRYUP_HOME: join(dir, 'state') };
  const options = {
    host: 'antigravity',
    mcp,
    scope: 'global',
    project: work,
    activation: 'both',
    mode: 'finish',
    runtimeConfig: { mode: 'finish' }
  };
  const deps = {
    env,
    discovery: () => ({
      host: 'antigravity',
      version: contract('antigravity').versions.at(-1),
      available: true,
      checked: true,
      contract: contract('antigravity')
    })
  };
  const r = install(options, deps),
    directory = join(env.HURRYUP_HOME, 'installations', r.installationId);
  if (preInvocation) {
    const hook = join(dir, 'terminate.mjs');
    writeFileSync(hook, `process.stdout.write(${JSON.stringify(JSON.stringify(preInvocation))});`);
    const hooks = join(dir, '.gemini', 'config', 'hooks.json');
    const config = JSON.parse(readFileSync(hooks, 'utf8'));
    config['hurry-up'].PreInvocation = [{ command: `${JSON.stringify(process.execPath)} ${JSON.stringify(hook)}` }];
    writeFileSync(hooks, JSON.stringify(config));
  }
  // agy's side request (the conversation title) carries no tools; every agent model call carries the full tool list.
  const fake = await fakeGemini({
    script: (body, entry) => (toolNames(body).length ? script(body, { work, ...entry }) : { text: 'Fixture Title' })
  });
  t.after(() => fake.close());
  mkdirSync(join(dir, '.gemini', 'antigravity-cli'), { recursive: true });
  writeFileSync(join(dir, '.gemini', 'antigravity-cli', 'settings.json'), JSON.stringify({ modelProvider: 'gemini' }));
  // Loopback to the fake only; writes under the real home are confined to this private fixture.
  const policy = `(version 1) (allow default) (deny network*) (allow network-outbound (remote ip "localhost:${fake.port}")) (allow network-inbound (local ip "localhost:*")) (deny file-write* (require-all (subpath ${JSON.stringify(userInfo().homedir)}) (require-not (subpath ${JSON.stringify(dir)}))))`;
  const run = await new Promise(resolve => {
    const c = spawn('/usr/bin/sandbox-exec', ['-p', policy, AGY, '-p', prompt, '--output-format', 'stream-json'], {
      cwd: work,
      env: { ...env, GEMINI_API_KEY: 'loopback-only', GOOGLE_GEMINI_BASE_URL: fake.baseURL },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let out = '',
      err = '';
    c.stdout.on('data', d => {
      out += d;
    });
    c.stderr.on('data', d => {
      err += d;
    });
    const timer = setTimeout(() => c.kill('SIGKILL'), 120000);
    c.on('close', code => {
      clearTimeout(timer);
      resolve({ code, out, err, pid: c.pid });
    });
  });
  const main = fake.requests.filter(q => toolNames(q.body).length);
  const rows = () => {
    const f = join(directory, 'runtime', 'observations.jsonl');
    return existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n').map(JSON.parse) : [];
  };
  const results = q => functionResponses(q.body).map(f => JSON.stringify(f.response));
  const records = () =>
    readdirSync(join(directory, 'runtime', 'turns')).map(
      f => JSON.parse(readFileSync(join(directory, 'runtime', 'turns', f), 'utf8')).value
    );
  return {
    run,
    main,
    rows,
    records,
    options,
    deps,
    results,
    text: q => JSON.stringify(q?.body ?? {}),
    log: `${run.err}\n${run.out}`.slice(-4000)
  };
}

// A helper's conversation starts with agy's SYSTEM_MESSAGE carrying the parent's message; a root's with <USER_REQUEST>.
const isHelper = body => !JSON.stringify(body.contents?.[0] ?? {}).includes('<USER_REQUEST>');
// Each call follows the tools this version declares: agy 1.4 reads a file with read_file { Path } (view_file { AbsolutePath }
// before), starts one helper per invoke_subagent call (a Subagents list before) and takes no toolSummary or toolAction.
const declared = (body, name) => (body?.tools ?? []).flatMap(t => t.functionDeclarations ?? []).find(d => d.name === name);
const properties = (body, name) => {
  const d = declared(body, name);
  return (d?.parametersJsonSchema ?? d?.parameters)?.properties ?? {};
};
const call = (body, name, args, toolSummary, toolAction) => ({
  call: { name, args: 'toolAction' in properties(body, 'run_command') ? { ...args, toolSummary, toolAction } : args }
});
const viewTask = (body, work) =>
  declared(body, 'read_file')
    ? call(body, 'read_file', { Path: join(work, 'TASK.md') })
    : call(body, 'view_file', { AbsolutePath: join(work, 'TASK.md') }, 'File view', 'Viewing file');
const readThenAnswer = (body, { work }) => (functionResponses(body).length === 0 ? viewTask(body, work) : { text: 'Done.' });
const HELPER = { TypeName: 'self', Prompt: 'CHILDMARK read TASK.md and report.', Role: 'Fixture Helper' };

for (const version of contract('antigravity').versions) {
  const AGY = pinnedCLI(`agy/${version}/antigravity`);
  const skip =
    process.platform !== 'darwin'
      ? 'loopback confinement needs macOS sandbox-exec'
      : !existsSync(AGY) && `Antigravity CLI ${version} is not installed under .bench-local/cli/agy`;

  test(
    `real Antigravity CLI ${version} with Hurry Up: the announcement reaches the first model call, the tool runs, the turn finishes`,
    { skip },
    async t => {
      const s = await session(t, AGY, 'HURRY UP 5m\nread TASK.md and summarize it.', readThenAnswer);
      assert.equal(s.run.code, 0, s.log);
      assert.equal(s.main.length, 2, s.log);
      assert.match(s.text(s.main[0]), /HURRYUP: Active limit: 5m/, 'PreInvocation injectSteps reaches the first model call');
      const [result] = s.results(s.main[1]);
      assert.match(result, /TASKMARK/, 'view_file ran: the model saw the file');
      assert.doesNotMatch(result, /denied by pre-tool hook/);
      const rows = s.rows();
      assert.equal(rows.filter(r => r.kind === 'activation' && r.active).length, 1);
      assert.ok(rows.some(r => r.kind === 'finish'));
      assert.ok(
        rows.every(r => r.kind !== 'boundary' || r.allow),
        'nothing was refused'
      );
      // agy starts its hooks directly: the hook's parent is the agy process, recorded so a turn it leaves open stops blocking
      // uninstall once it exits.
      const hosts = s.records().flatMap(r => Object.values(r.hosts ?? {}));
      assert.ok(hosts.length > 0 && hosts.every(h => h.pid === s.run.pid), 'the recorded host process is agy itself');
      assert.equal(status(s.options, s.deps).active, false);
      assert.equal(uninstall(s.options, s.deps).registered, false);
    }
  );

  // A helper's first PreInvocation (invocationNum 0, initialNumSteps 0) comes before agy has written its transcript, so nothing
  // names its parent yet: it is attached at its first tool call (step 0 is then the SYSTEM_MESSAGE with sender=<parent>), and the
  // guidance reaches it from its second model call on. The helper therefore makes one tool call.
  test(
    `real Antigravity CLI ${version} with a helper (invoke_subagent): the helper is attached, told it shares the limit, and both finish`,
    {
      skip
    },
    async t => {
      const s = await session(t, AGY, 'HURRY UP 5m\nuse a helper to read TASK.md.', (body, ctx) => {
        if (isHelper(body)) return readThenAnswer(body, ctx);
        return functionResponses(body).length === 0
          ? call(
              body,
              'invoke_subagent',
              'Subagents' in properties(body, 'invoke_subagent') ? { Subagents: [HELPER] } : HELPER,
              'Subagent',
              'Invoking subagent'
            )
          : { text: 'Done.' };
      });
      assert.equal(s.run.code, 0, s.log);
      const helper = s.main.filter(q => isHelper(q.body));
      assert.ok(helper.length >= 2, 'agy ran the helper as its own conversation against the fake');
      assert.match(s.results(helper[1])[0] ?? '', /TASKMARK/, "the helper's tool ran");
      assert.ok(
        helper.every(q => !/cannot validate its control state/.test(s.text(q))),
        'no hook failure reached the helper'
      );
      assert.ok(
        helper.some(q => s.text(q).includes('You are a helper sharing')),
        'the helper was told it shares the limit'
      );
      const rows = s.rows();
      assert.equal(rows.filter(r => r.kind === 'attach').length, 1);
      assert.equal(new Set(rows.filter(r => r.kind === 'finish').map(r => r.participant)).size, 2);
      const hosts = s.records().flatMap(r => Object.values(r.hosts ?? {}));
      assert.ok(hosts.length === 2 && hosts.every(h => h.pid === s.run.pid), 'the helper runs in the same agy process');
    }
  );

  // agy loads MCP tools lazily: the model calls them through call_mcp_tool { ServerName, ToolName, Arguments }, and PreToolUse
  // sees that name. The hook's deny is the answer; it reaches the model even though headless agy would auto-deny the MCP
  // permission (the default settings here grant none), and the server's tool is never called.
  test(
    `real Antigravity CLI ${version}: hurryup_status through call_mcp_tool is answered by the hook with the current status`,
    {
      skip
    },
    async t => {
      const s = await session(
        t,
        AGY,
        'HURRY UP 5m\ncheck the status, then answer.',
        body =>
          functionResponses(body).length === 0
            ? call(
                body,
                'call_mcp_tool',
                { ServerName: 'hurryup-antigravity', ToolName: 'hurryup_status', Arguments: {} },
                'Status check',
                'Checking status'
              )
            : { text: 'Done.' },
        { mcp: true }
      );
      assert.equal(s.run.code, 0, s.log);
      assert.match(
        s.main[0].body.systemInstruction.parts.map(p => p.text).join('\n'),
        /# hurryup-antigravity\nLazy:\nhurryup_status\nhurryup_clock/,
        "agy listed the server's tools as lazy"
      );
      assert.ok(s.main.length >= 2, 'the model was called again after the status call');
      const [result] = s.results(s.main[1]);
      assert.match(result, /tool call denied by pre-tool hook: [^"]*Elapsed/, "the status text reached the model as the hook's answer");
      assert.ok(
        s.rows().every(r => r.kind !== 'boundary' || !r.eventId.startsWith('tool:')),
        'a status call is not task work'
      );
    }
  );

  test(
    `real Antigravity CLI ${version} with Hurry Up, no limit asked: nothing is recorded, refused or shown to the model`,
    { skip },
    async t => {
      const s = await session(t, AGY, 'Read TASK.md and summarize it.', readThenAnswer);
      assert.equal(s.run.code, 0, s.log);
      assert.equal(s.main.length, 2, s.log);
      assert.match(s.results(s.main[1])[0], /TASKMARK/, 'view_file ran');
      for (const q of s.main) {
        assert.doesNotMatch(s.text(q), /HURRYUP/);
        assert.doesNotMatch(s.text(q), /denied by pre-tool hook/);
      }
      // As for every host, an ordinary request leaves its inactive reading (capture, activation) and unlimited boundaries; no limit.
      const rows = s.rows();
      assert.deepEqual(
        rows.filter(r => r.kind === 'activation').map(r => [r.active, r.decisionKind]),
        [[false, 'inactive']]
      );
      assert.deepEqual(
        [...new Set(rows.map(r => r.kind))].filter(k => !['capture', 'activation', 'boundary'].includes(k)),
        []
      );
      assert.ok(
        rows.every(r => (r.limitsHash ?? null) === null && (r.deadlineAt ?? null) === null),
        'no limit was recorded'
      );
      assert.ok(
        rows.filter(r => r.kind === 'boundary').every(r => r.allow && r.policy === null),
        'no boundary applied a policy'
      );
      assert.equal(status(s.options, s.deps).active, false);
    }
  );
}

const AGY_VERSION = contract('antigravity').versions.at(-1),
  AGY_LATEST = pinnedCLI(`agy/${AGY_VERSION}/antigravity`);
test(
  `real Antigravity CLI ${AGY_VERSION}: PreInvocation termination stops the turn before inference`,
  {
    skip: process.platform !== 'darwin' || !existsSync(AGY_LATEST)
  },
  async t => {
    const s = await session(t, AGY_LATEST, 'Read TASK.md.', readThenAnswer, {
      preInvocation: { terminationBehavior: 'terminate' }
    });
    assert.notEqual(s.run.code, null, s.log);
    assert.equal(s.main.length, 0, 'no agent model call after the veto');
  }
);
