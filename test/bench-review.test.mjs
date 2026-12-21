import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { temporary, environment, profile } from './bench-helpers.mjs';
import { createAdmission, admitNative, admissionReady, childGuard, ToolCallObserver } from '../bench/admission.mjs';
import { configureSafety } from '../bench/safety.mjs';
import { hash } from '../bench/util.mjs';
import { command, launch, processIdentity } from '../bench/process.mjs';
import { inspectHost } from '../bench/hosts.mjs';
import { retainProvenance, assess, pseudonymousId } from '../bench/evidence.mjs';
import { gateway } from '../bench/gateway.mjs';
import { fakeProvider } from '../bench/fake-provider.mjs';

test('bench streamed tool identities retain native IDs rather than stream indexes', () => {
  const o = new ToolCallObserver();
  o.observe({
    choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'native-call', function: { name: 'read', arguments: '{' } }] } }]
  });
  o.observe({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '}' } }] } }] });
  assert.equal(o.values()[0].id, 'native-call');
  const m = new ToolCallObserver();
  m.observe({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'native-message-call', name: 'Read' } });
  assert.equal(m.values()[0].id, 'native-message-call');
});
test('bench Responses observer records client-executed tool items besides function_call', () => {
  // Live Codex 0.147.0 sent apply_patch as a custom_tool_call with freeform input; the gateway saw no tool call and the bench
  // then took the response for a text-only answer.
  const o = new ToolCallObserver();
  o.observe({
    type: 'response.output_item.done',
    item: { type: 'custom_tool_call', call_id: 'c1', name: 'apply_patch', input: '*** Begin Patch\n*** End Patch' }
  });
  o.observe({
    type: 'response.output_item.done',
    item: { type: 'local_shell_call', call_id: 'c2', action: { type: 'exec', command: ['true'] } }
  });
  o.observe({
    type: 'response.completed',
    response: {
      output: [
        { type: 'custom_tool_call', call_id: 'c1', name: 'apply_patch', input: '*** Begin Patch\n*** End Patch' },
        { type: 'function_call', call_id: 'c3', name: 'spawn_agent', arguments: '{"message":"m"}' },
        { type: 'message', content: [] },
        { type: 'reasoning' },
        { type: 'web_search_call', id: 'w' }
      ]
    }
  });
  assert.deepEqual(
    o.values().map(c => [c.id, c.name, c.args]),
    [
      ['c1', 'apply_patch', { input: '*** Begin Patch\n*** End Patch' }],
      ['c2', 'local_shell', { type: 'exec', command: ['true'] }],
      ['c3', 'spawn_agent', { message: 'm' }]
    ]
  );
});
test('bench descendant cleanup intervention cannot certify product stop', () => {
  const r = assess(
    { host: 'codex', topology: 'single', arm: 'product', mode: 'immediate', caseName: 'over', timeMs: 1000 },
    {
      events: [
        { kind: 'receipt', participant: 'root', trusted: true },
        { kind: 'stop', participant: 'root', source: 'installed-product', confirmed: true, trusted: true }
      ],
      processResult: { code: 0, cleanupIntervention: true }
    }
  );
  assert.notEqual(r.assertions.find(a => a.id === 'product-targeted-stop').outcome, 'passed');
  assert.equal(r.assertions.find(a => a.id === 'bench-watchdog').outcome, 'failed');
});
test('bench native admission is lifetime bounded, replay safe and denies missing identities', t => {
  const root = temporary(t),
    file = path.join(root, 'admission.json');
  createAdmission(file, 'codex', 1);
  assert.throws(() => admissionReady(file), { code: 'ADMISSION_NOT_LOADED' });
  assert.equal(admitNative(file, { kind: 'ready' }).allow, true);
  admissionReady(file);
  const one = { participant: 'root', id: 'call-1', name: 'spawn_agent', args: { message: 'task' } };
  assert.equal(admitNative(file, one).allow, true);
  assert.equal(admitNative(file, one).replay, true);
  assert.equal(admitNative(file, { ...one, id: 'call-2' }).reason, 'CHILD_CEILING');
  assert.equal(admitNative(file, { ...one, args: { message: 'changed' } }).reason, 'ADMISSION_REPLAY');
  assert.equal(admitNative(file, { ...one, id: '' }).allow, false);
});
for (const [host, name, args] of [
  ['codex', 'spawn_agent', {}],
  ['codex', 'collaborationspawn_agent', {}],
  ['codex', 'multi_agent_v1.spawn_agent', {}],
  ['claude', 'Agent', {}],
  ['opencode', 'task', {}],
  ['opencode', 'subagent', { agent: 'general', description: 'd', prompt: 'p' }]
])
  test(`bench ${host} native delegation counter includes exact creation count (${name})`, () => {
    const count = 1,
      guard = childGuard({ host, ceiling: count });
    guard.reserve([{ id: 'first', name, args }], 1);
    assert.equal(guard.used, count);
    assert.throws(() => guard.reserve([{ id: 'second', name, args }], 2), { code: 'CHILD_CEILING' });
  });
test('bench streamed delegation is denied before any tool bytes reach host', async t => {
  const root = temporary(t),
    p = profile(root),
    upstream = await fakeProvider({ protocol: 'responses', script: [{ tool: { name: 'spawn_agent', arguments: { message: 'child' } } }] });
  t.after(() => upstream.close());
  const gate = await gateway({
    route: { ...p.routes.approved, baseURL: upstream.baseURL },
    secret: 'dummy',
    limits: p.limits,
    admission: childGuard({ host: 'codex', ceiling: 0 })
  });
  t.after(() => gate.close());
  const r = await fetch(gate.baseURL + '/responses', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + gate.key, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'fixture-model', input: 'test', stream: true })
  });
  assert.equal(r.status, 502);
  assert.ok(!(await r.text()).includes('response.output_item'));
  assert.equal(gate.observed.at(-1).code, 'CHILD_CEILING');
});
test('bench actual command hook guard invokes public stdin protocol and denies second child', async t => {
  const root = temporary(t),
    env = environment(root);
  const safety = configureSafety('claude', { env, ceiling: 1 });
  const entry = path.resolve('bench/safety.mjs');
  const call = async input =>
    JSON.parse(
      (await command(process.execPath, [entry, safety.file, 'claude'], { cwd: root, env, input: JSON.stringify(input), wallMs: 5000 }))
        .stdout
    );
  assert.deepEqual(await call({ hook_event_name: 'UserPromptSubmit' }), {});
  safety.verify();
  assert.deepEqual(
    await call({ hook_event_name: 'PreToolUse', session_id: 'root', tool_use_id: 'one', tool_name: 'Agent', tool_input: {} }),
    {}
  );
  assert.equal(
    (await call({ hook_event_name: 'PreToolUse', session_id: 'root', tool_use_id: 'two', tool_name: 'Agent', tool_input: {} }))
      .hookSpecificOutput.permissionDecision,
    'deny'
  );
  // The host's session end is recorded (hashed identity only), so a live run shows whether the host sent it.
  assert.deepEqual(await call({ hook_event_name: 'SessionEnd', session_id: 'root', reason: 'other' }), {});
  const ended = JSON.parse(fs.readFileSync(safety.file)).actions.filter(a => a.name === 'SessionEnd');
  assert.equal(ended.length, 1);
  assert.equal(ended[0].participant, hash('root'));
  assert.equal(JSON.stringify(ended[0]).includes('other'), false);
});
test('bench discovers version drift behind an unchanged launcher', async t => {
  const root = temporary(t),
    entry = path.join(root, 'launcher.mjs'),
    v = path.join(root, 'version.txt');
  fs.writeFileSync(v, '1.2.3');
  fs.writeFileSync(
    entry,
    `import fs from 'node:fs';console.log(process.argv.includes('--version')?fs.readFileSync(${JSON.stringify(v)},'utf8'):'help');`
  );
  const first = await inspectHost('codex', { executable: entry, expectedVersion: '1.2.3' });
  fs.writeFileSync(v, '1.2.4');
  const second = await inspectHost('codex', { executable: entry, expectedVersion: '1.2.3' });
  assert.equal(first.executable.sha256, second.executable.sha256);
  assert.equal(second.status, 'version-mismatch');
  assert.notEqual(first.versionHash, second.versionHash);
});
test('bench process-tree cleanup owns an orphan even after original program exits', async t => {
  const root = temporary(t),
    env = environment(root),
    pidfile = path.join(root, 'child.pid');
  const program = `const fs=require('node:fs'),{spawn}=require('node:child_process');const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});fs.writeFileSync(${JSON.stringify(pidfile)},String(c.pid));c.unref();setTimeout(()=>process.exit(0),400);`;
  const p = launch(process.execPath, ['-e', program], { cwd: root, env, wallMs: 1200 });
  await p.result;
  const pid = Number(fs.readFileSync(pidfile, 'utf8'));
  await p.stop();
  assert.equal(processIdentity(pid), null);
  if (process.platform === 'win32') {
    assert.match(p.record.jobName, /^Local\\HurryUpBench_/);
    assert.equal(p.record.jobVerified, true);
  }
});
test('bench provenance preserves exact event joins but not raw candidate text', () => {
  const x = retainProvenance({
    observations: [
      {
        kind: 'steer',
        eventId: 'origin',
        deliveryEventId: 'later',
        effectId: 'effect',
        participant: 'hash',
        textHash: 'hash',
        prompt: 'private',
        text: 'private'
      }
    ],
    events: [{ kind: 'delivery', opportunity: 'origin', participant: 'hash', requestId: 'request' }]
  });
  // Non-structural identifiers are retained as their consistent pseudonyms, so the effect and delivery joins survive.
  assert.equal(x.product[0].eventId, pseudonymousId('origin'));
  assert.equal(x.product[0].deliveryEventId, pseudonymousId('later'));
  assert.equal(x.normalized[0].opportunity, x.product[0].eventId);
  assert.ok(!JSON.stringify(x).includes('private'));
  assert.equal(x.normalized[0].requestId, 'request');
});
