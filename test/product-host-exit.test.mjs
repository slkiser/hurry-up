import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Controller } from '../integrations/common.mjs';
import { contract } from '../integrations/registry.mjs';
import { privateTemp } from './private-temp.mjs';

// Hosts exit, or abandon a helper, in ways no per-event callback reports (Codex exec exited
// with a helper mid-request; Claude TaskStop stopped helpers without a stop event). Every in-process
// integration finishes what it still drives when its process exits. Real child processes; no model or network.
const repo = new URL('..', import.meta.url);
function setup(t, host) {
  const dir = privateTemp('hurryup-exit-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, 'installation.json');
  writeFileSync(
    config,
    JSON.stringify({
      version: 1,
      installationId: 'exit-test',
      host,
      hostVersion: contract(host).versions[0],
      payloadHash: 'test-build',
      directory: dir,
      runtimeDirectory: join(dir, 'runtime'),
      activation: 'both',
      config: { mode: 'finish' },
      capabilities: contract(host).capabilities
    })
  );
  return { dir, config };
}
function run(dir, body) {
  const script = join(dir, 'probe.mjs');
  writeFileSync(script, body);
  const r = spawnSync(process.execPath, [script], { encoding: 'utf8', timeout: 20000 });
  assert.equal(r.status, 0, r.stderr);
}
const mod = name => JSON.stringify(new URL(`integrations/${name}`, repo).href);
function ended(config) {
  const c = new Controller(config),
    root = c.require('root'),
    state = c.runtime.read(root.root);
  return { state, finishes: c.runtime.read(root.root) && Object.fromEntries(Object.entries(state.people).map(([k, p]) => [k, p.active])) };
}

test('Pi: a process exit ends the participant it drives and settles its in-flight request', t => {
  const { dir, config } = setup(t, 'pi');
  run(
    dir,
    `
    const { extension } = await import(${mod('pi.mjs')});
    const handlers = {}, tools = {}, entries = [];
    const pi = { on: (n, f) => { handlers[n] = f; }, registerTool: x => { tools[x.name] = x; }, appendEntry: (customType, data) => entries.push({ type: 'custom', customType, data }), sendMessage() {}, getAllTools: () => [], getActiveTools: () => [], setActiveTools() {} };
    const context = { sessionManager: { getSessionId: () => 'root', getEntries: () => entries }, model: { provider: 'fixture', id: 'model' }, abort() {}, isIdle: () => false };
    const { controller: c } = extension(pi, ${JSON.stringify(config)}, { fetcher: async () => { throw new Error('offline'); } });
    handlers.input({ text: 'HURRYUP 5m', source: 'interactive' }, context);
    await handlers.before_agent_start({ prompt: 'HURRYUP 5m' }, context);
    const root = c.require('root');
    c.event(root, { id: 'expect:r', type: 'expect', activity: 'r', pending: true, price: null });
    process.exit(0);`
  );
  const { state, finishes } = ended(config);
  assert.deepEqual(finishes, { root: false });
  assert.deepEqual(state.inflight, {});
});

test('OpenCode: a process exit ends the root and its helper session and settles their in-flight requests', t => {
  const { dir, config } = setup(t, 'opencode');
  run(
    dir,
    `
    const { createPlugin } = await import(${mod('opencode.mjs')});
    const schema = new Proxy(() => schema, { get: () => schema, apply: () => schema }), tool = v => v; tool.schema = schema;
    const client = { session: { get: async ({ path }) => ({ data: { id: path.id, ...(path.id === 'child' ? { parentID: 'root' } : {}) } }), messages: async () => ({ data: [{ info: { role: 'assistant', id: 'a', parentID: 'turn' }, parts: [{ type: 'tool', callID: 'delegate', state: { metadata: { sessionId: 'child' } } }] }] }), abort: async () => ({}), status: async () => ({ data: {} }) } };
    const hooks = await createPlugin({ client }, ${JSON.stringify(config)}, tool, { fetcher: async () => { throw new Error('offline'); } });
    await hooks['chat.message']({ sessionID: 'root' }, { message: { id: 'turn' }, parts: [{ type: 'text', text: 'HURRYUP 5m' }] });
    await hooks['chat.message']({ sessionID: 'child' }, { message: { id: 'child-turn' }, parts: [{ type: 'text', text: 'investigate' }] });
    // Each session's next model request is registered and in flight when the process exits.
    for (const session of ['root', 'child']) await hooks['experimental.chat.messages.transform']({}, { messages: [{ info: { role: 'user', id: session === 'root' ? 'turn' : 'child-turn', sessionID: session }, parts: [] }] });
    process.exit(0);`
  );
  const { state, finishes } = ended(config);
  assert.deepEqual(finishes, { root: false, child: false });
  assert.deepEqual(state.inflight, {});
});

test('OpenCode records its process at helper attachment', t => {
  // OpenCode helpers always run in the host process: recorded at attach.
  const d = setup(t, 'opencode'),
    oc = new Controller(d.config),
    r2 = oc.receive('root', 'turn', 'HURRYUP 5m');
  oc.attach(r2, 'child');
  assert.equal(oc.runtime.receipt(r2.root).hosts.child.pid, process.pid);
});
