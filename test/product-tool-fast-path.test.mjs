import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { lifecycleHook } from './product-install.mjs';
import { observations } from './product-harness.mjs';
import { Controller, toolWork } from '../integrations/common.mjs';
import { inactiveTool } from '../integrations/command-hook.mjs';
import { codexTypedShell } from '../integrations/codex-lifecycle.mjs';
import { clock } from '../src/store.mjs';

function fixture(t, host) {
  const f = lifecycleHook(t, host);
  const root = { session_id: 'session', [host === 'codex' ? 'turn_id' : 'prompt_id']: 'turn', cwd: f.dir };
  if (host === 'codex') {
    root.transcript_path = join(f.dir, 'rollout.jsonl');
    writeFileSync(root.transcript_path, JSON.stringify({ type: 'session_meta', payload: { id: root.session_id } }) + '\n');
  }
  const invoke = input =>
    spawnSync(process.execPath, [join(f.directory, 'codex-hook.mjs')], {
      input: JSON.stringify(input),
      env: f.env,
      encoding: 'utf8',
      timeout: 15000
    });
  const send = input => {
    if (host !== 'codex') return f.send(input);
    const result = invoke(input);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const tool = {
    ...root,
    hook_event_name: 'PreToolUse',
    tool_use_id: 'ordinary',
    tool_name: host === 'codex' ? 'exec_command' : 'Bash',
    tool_input: { command: 'pwd' }
  };
  assert.deepEqual(send({ ...root, hook_event_name: 'UserPromptSubmit', prompt: 'Read the repository.' }), {});
  const c = new Controller(f.config);
  const binding = c.lookup(root.session_id);
  return { ...f, invoke, send, tool, c, binding, boundaries: () => observations(f.directory)('boundary').map(r => r.eventId) };
}

for (const host of ['codex', 'claude']) {
  test(host + ' skips ordinary inactive tool work and sees same-turn activation on the very next call', t => {
    const { send, tool, c, binding, boundaries } = fixture(t, host);
    const post = { ...tool, hook_event_name: 'PostToolUse', tool_response: 'ok' };
    assert.deepEqual(send(tool), { hookSpecificOutput: { hookEventName: 'PreToolUse' } });
    assert.deepEqual(send(post), {});
    assert.deepEqual(boundaries(), []);
    if (host === 'claude') {
      // Claude uses a supplied agent_id for lookup, even if the identifier is invalid.
      assert.equal(send({ ...tool, agent_id: '' }).hookSpecificOutput.permissionDecision, 'deny');
    } else {
      // A rollout naming another thread must never inherit this session's inactive receipt.
      writeFileSync(tool.transcript_path, JSON.stringify({ type: 'session_meta', payload: { id: 'other' } }) + '\n');
      assert.equal(send(tool).hookSpecificOutput.permissionDecision, 'deny');
      writeFileSync(tool.transcript_path, JSON.stringify({ type: 'session_meta', payload: { id: tool.session_id } }) + '\n');
    }
    send({ ...tool, tool_use_id: 'arm', tool_input: { command: 'hurry-up arm --persist --time 5m --mode stop-and-report' } });
    assert.ok(c.runtime.read(binding.root).intent.persistent);
    send({ ...tool, tool_use_id: 'active' });
    send({ ...post, tool_use_id: 'active' });
    assert.ok(boundaries().includes('PreToolUse:active'));
    assert.ok(boundaries().includes('PostToolUse:active'));
    // Move the request start before the deadline without sleeping or changing the system clock.
    c.runtime.store.transaction(binding.root, value => {
      value.state.start.wall -= 301000;
      return { value };
    });
    const expired = send({ ...tool, tool_use_id: 'expired' });
    assert.equal(expired.hookSpecificOutput.permissionDecision, 'deny');
    assert.equal(c.runtime.read(binding.root).triggered, true);
  });
}

test('Codex refuses missing or damaged state and still verifies the entire payload before an inactive tool', t => {
  const { send, tool, c, binding, installed, invoke } = fixture(t, 'codex');
  const denied = input => assert.equal(send(input).hookSpecificOutput.permissionDecision, 'deny');
  const path = c.runtime.store.path(binding.root);
  const receipt = readFileSync(path);
  renameSync(path, path + '.saved');
  denied(tool);
  writeFileSync(path, '{"value":null,"checksum":"wrong"}');
  denied(tool);
  writeFileSync(path, receipt);
  const session = c.bindings.path(c.key(binding.session)),
    record = readFileSync(session);
  writeFileSync(session, '{');
  denied(tool);
  writeFileSync(session, record);
  assert.deepEqual(send(tool), { hookSpecificOutput: { hookEventName: 'PreToolUse' } });
  writeFileSync(join(installed.payload, 'integrations', 'hooks.mjs'), 'changed');
  assert.equal(invoke(tool).status, 2);
});

test('Codex still tracks terminals and uncovered delegation before a spend cap is armed', t => {
  const { send, tool, c, binding, boundaries } = fixture(t, 'codex');
  const shell = { ...tool, tool_use_id: 'shell', tool_input: { cmd: 'bash -i' } };
  send(shell);
  const terminals = () => Object.keys(c.bindings.read({ codexTerminals: tool.session_id }));
  assert.equal(terminals().length, 1);
  // A final result can carry an ordinary command instead of the original interactive one.
  // Only the saved terminal id distinguishes this from a fast-path post.
  send({ ...tool, tool_use_id: shell.tool_use_id, hook_event_name: 'PostToolUse', tool_response: 'exit' });
  assert.equal(terminals().length, 0);
  send({ ...tool, tool_use_id: 'outside', tool_input: { cmd: 't3 thread start' } });
  assert.equal(c.runtime.receipt(binding.root).uncoveredHelpers, true);
  c.runtime.arm(binding, ['--spend', '1'], { current: () => true });
  assert.equal(send(tool).hookSpecificOutput.permissionDecision, 'deny');
  assert.ok(boundaries().includes('PreToolUse:ordinary'));
});

test('T3 root work requires a recorded transcript and an intact ownership record', t => {
  const { c, send, tool, boundaries } = fixture(t, 'claude');
  const t3 = { thread: 'thread', request: 'request', run: 'run', instance: 'claudeAgent' };
  c.receive('local', 'turn', 'Ordinary work', { t3 });
  const event = { ...tool, session_id: 'local' };
  send({ ...event, tool_use_id: 'register' });
  assert.ok(boundaries().includes('PreToolUse:register'));
  send(event);
  assert.ok(!boundaries().includes('PreToolUse:ordinary'));
  send({ ...event, hook_event_name: 'PostToolUse', tool_input: undefined });
  assert.ok(boundaries().includes('PostToolUse:ordinary'));
  writeFileSync(c.t3Store.path({ ownership: t3.thread }), '{');
  assert.equal(send(event).hookSpecificOutput.permissionDecision, 'deny');
});

test('a recorded host without a matching ancestor returns to the full handler', t => {
  const { c, binding, tool, send, boundaries } = fixture(t, 'codex');
  c.runtime.recordHost(binding.root, binding.session, { pid: process.pid, boot: clock().boot }, binding);
  send(tool);
  assert.ok(boundaries().includes('PreToolUse:ordinary'));
});

test('inactive probes never create missing installation or runtime directories', t => {
  const { c, tool } = fixture(t, 'claude');
  const { directory, runtimeDirectory } = c.install;
  for (const path of [c.runtime.store.directory, c.bindings.directory, runtimeDirectory, directory]) {
    renameSync(path, path + '.saved');
    assert.equal(inactiveTool(c.install, tool), null);
    assert.equal(existsSync(path), false, path);
    renameSync(path + '.saved', path);
  }
});

test('shell posts with absent or truncated input always reach the full handler', t => {
  const { send, tool, boundaries } = fixture(t, 'codex');
  for (const [index, tool_input] of [undefined, null, {}, [], { cmd: null }, 'truncated'].entries()) {
    const tool_use_id = 'post-' + index;
    send({ ...tool, hook_event_name: 'PostToolUse', tool_use_id, tool_input, tool_response: 'ok' });
    assert.ok(boundaries().includes('PostToolUse:' + tool_use_id));
  }
});

for (const [host, tool_name] of [
  ['codex', 'functions.exec_command'],
  ['codex', 'shell_command'],
  ['claude', 'Bash']
]) {
  test(tool_name + ' records shell delegation before a limit is armed', t => {
    const { c, binding, tool, send } = fixture(t, host);
    const tool_input = { command: 'env t3 thread start' };
    assert.equal(toolWork(host, tool_name.replace(/^functions\./, ''), tool_input).work, 'delegate');
    assert.equal(c.runtime.receipt(binding.root).uncoveredHelpers, undefined);
    send({ ...tool, tool_name, tool_input });
    assert.equal(c.runtime.receipt(binding.root).uncoveredHelpers, true);
  });
}

test('the inactive probe defers to Codex terminal detection for nested commands and detector failures', t => {
  const { c, tool } = fixture(t, 'codex');
  for (const tool_input of [
    { cmd: 'env -S "bash -l"' },
    {
      get cmd() {
        throw new RangeError('unreadable command');
      }
    }
  ]) {
    assert.equal(codexTypedShell(tool.tool_name, tool_input), true);
    assert.equal(inactiveTool(c.install, { ...tool, tool_input }), null);
  }
});
