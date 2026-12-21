// Explicit, network-denied SDK method regression. No AgentSession, model runtime,
// provider, saved profile, or authentication store is opened.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { extension } from '../../integrations/pi.mjs';
import { contract } from '../../integrations/registry.mjs';
import { environment } from '../../bench/workspace.mjs';
import { command } from '../../bench/process.mjs';
import { piToolApi } from '../pi-tools.mjs';

if (process.argv[2] === '--inside') {
  const sdk = process.argv[3],
    version = JSON.parse(fs.readFileSync(path.join(sdk, 'package.json'))).version;
  assert.ok(['0.84.4', '0.86.1', '1.0.0', '1.3.0', '1.4.0', '1.5.0'].includes(version));
  const { AgentSession } = await import(pathToFileURL(path.join(sdk, 'dist/core/agent-session.js')));
  const queue = [],
    appended = [],
    deferred = [],
    pending = [];
  let turns = 0;
  const receiver = {
    isStreaming: true,
    agent: { steer: m => queue.push(m) },
    _pendingCustomMessages: deferred,
    _appendCustomMessage: m => appended.push(m),
    _runAgentPrompt: () => {
      turns++;
    }
  };
  const handlers = {},
    entries = [];
  const pi = {
    on: (name, fn) => {
      handlers[name] = fn;
    },
    registerTool() {},
    appendEntry(customType, data) {
      entries.push({ type: 'custom', customType, data });
    },
    sendMessage(message, options) {
      pending.push(AgentSession.prototype.sendCustomMessage.call(receiver, message, options));
    },
    ...piToolApi({})
  };
  const dir = process.env.HURRYUP_HOME,
    config = {
      version: 1,
      installationId: 'idle-check',
      host: 'pi',
      hostVersion: version,
      directory: dir,
      runtimeDirectory: path.join(dir, 'runtime'),
      payloadHash: 'fixture',
      activation: 'explicit',
      capabilities: contract('pi').capabilities
    };
  const ctx = { sessionManager: { getSessionId: () => 'root', getEntries: () => entries }, isIdle: () => !receiver.isStreaming };
  const product = extension(pi, config);
  handlers.input({ text: 'An ordinary request.', source: 'interactive' }, ctx);
  const root = product.current();
  await product.driver.steer(root.agent, 'Active reminder', 'active');
  await Promise.all(pending);
  assert.equal(queue.length, 1);
  assert.equal(deferred.length, 0);
  assert.equal(turns, 0);
  receiver.isStreaming = false;
  await product.driver.steer(root.agent, 'Idle reminder', 'idle');
  await Promise.all(pending);
  assert.equal(appended.length, 1);
  assert.equal(queue.length, 1);
  assert.equal(turns, 0);
  assert.deepEqual(product.current(), root);
  handlers.session_shutdown();
  console.log(
    JSON.stringify({
      version,
      activeQueued: queue.length,
      idleAppended: appended.length,
      accidentalTurns: turns,
      network: 'denied',
      modelRequests: 0
    })
  );
} else {
  assert.equal(process.platform, 'darwin', 'This explicit native check requires sandbox-exec.');
  const sdk = path.resolve(process.argv[2]),
    root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'pi-idle-steering-'));
  try {
    const result = await command(
      '/usr/bin/sandbox-exec',
      ['-p', '(version 1) (allow default) (deny network*)', process.execPath, fileURLToPath(import.meta.url), '--inside', sdk],
      { cwd: root, env: environment(root), wallMs: 20000 }
    );
    assert.equal(result.code, 0, result.stderr);
    process.stdout.write(result.stdout);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
