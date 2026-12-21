import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, mkdirSync, readFileSync, readdirSync, rmSync, lstatSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseTOML } from 'smol-toml';

// Actual installer and its registered subprocess entry points, never adapter imports.
// Hook inputs below are synthetic contract fixtures, not provider-backed evidence.
export function checkInstalled({
  packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'),
  executable = 'codex'
} = {}) {
  const directory = mkdtempSync(path.join(realpathSync(os.tmpdir()), 'hurry-up installed acceptance ü '));
  const identity = lstatSync(directory),
    home = path.join(directory, 'home'),
    project = path.join(directory, 'project');
  for (const dir of [home, project, path.join(directory, 'tmp')]) mkdirSync(dir, { mode: 0o700 });
  const env = Object.fromEntries(
    ['PATH', 'SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT'].filter(k => process.env[k]).map(k => [k, process.env[k]])
  );
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, 'config'),
    XDG_DATA_HOME: path.join(home, 'data'),
    XDG_CACHE_HOME: path.join(home, 'cache'),
    APPDATA: path.join(home, 'appdata'),
    LOCALAPPDATA: path.join(home, 'localappdata'),
    TMPDIR: path.join(directory, 'tmp'),
    TMP: path.join(directory, 'tmp'),
    TEMP: path.join(directory, 'tmp'),
    CODEX_HOME: path.join(home, '.codex'),
    HURRYUP_HOME: path.join(home, 'hurry-up-state'),
    NO_COLOR: '1'
  });
  const checks = [];
  function run(command, args, input) {
    const r = spawnSync(command, args, {
      cwd: project,
      env,
      input,
      encoding: 'utf8',
      timeout: 30_000,
      maxBuffer: 1024 * 1024,
      windowsHide: true
    });
    assert.equal(r.error, undefined, `subprocess ${path.basename(command)} failed to execute`);
    assert.equal(r.status, 0, `subprocess ${path.basename(command)} exited ${r.status}`);
    return r.stdout;
  }
  const cli = command =>
    JSON.parse(
      run(process.execPath, [
        path.join(packageRoot, 'bin/hurry-up.mjs'),
        command,
        ...(command === 'install' ? ['--mcp'] : []),
        '--host',
        'codex',
        '--scope',
        'global',
        '--activation',
        'both',
        '--mode',
        'finish',
        ...(path.isAbsolute(executable) ? ['--executable', executable] : []),
        '--yes',
        '--json'
      ])
    );
  try {
    const version = run(executable, ['--version']).trim();
    assert.match(version, /codex-cli /);
    const installed = cli('install');
    assert.equal(installed.ok, true);
    assert.equal(installed.results[0].registered, true);
    assert.equal(installed.results[0].loaded, false);
    assert.equal(installed.results[0].nativeVerified, false);
    checks.push('normal-cli-install');
    const hooks = JSON.parse(readFileSync(path.join(env.CODEX_HOME, 'hooks.json'), 'utf8')).hooks;
    const mcp = parseTOML(readFileSync(path.join(env.CODEX_HOME, 'config.toml'), 'utf8')).mcp_servers.hurryup;
    const discovery = JSON.parse(run(executable, ['mcp', 'list', '--json']));
    assert.ok(discovery.some(server => server.name === 'hurryup'));
    checks.push('traffic-free-real-cli-mcp-discovery');
    const rpc = (method, params) =>
      JSON.parse(run(mcp.command, mcp.args, JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }) + '\n'));
    assert.deepEqual(
      rpc('tools/list')
        .result.tools.map(tool => tool.name)
        .sort(),
      ['hurryup_clock', 'hurryup_status']
    );
    checks.push('installed-read-tools-reachable');
    const hook = input => {
      const registration = hooks[input.hook_event_name][0].hooks[0];
      const output =
        process.platform === 'win32'
          ? run(env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', registration.commandWindows ?? registration.command], JSON.stringify(input))
          : run('/bin/sh', ['-c', registration.command], JSON.stringify(input));
      return JSON.parse(output || '{}');
    };
    const native = (hook_event_name, extra = {}) => ({ hook_event_name, session_id: 'fixture-root', turn_id: 'fixture-turn', ...extra });
    const prompt = 'HURRYUP $1\nFix the parser';
    const captured = hook(native('UserPromptSubmit', { prompt })),
      announced = captured.hookSpecificOutput?.additionalContext ?? '';
    assert.match(announced, /^HURRYUP: Active limit: \$1\.00 estimated API cost \(clock started at receipt/);
    checks.push('installed-deterministic-announcement');
    const binding = announced.match(/hurryup_status with binding ([a-f0-9]{48})/)?.[1];
    assert.ok(binding);
    const denied = tool =>
      hook(
        native('PreToolUse', {
          tool_name: tool,
          tool_use_id: `before-${tool}`,
          tool_input: { session_id: 'forged', turn_id: 'forged', parent: 'forged' }
        })
      ).hookSpecificOutput?.permissionDecision;
    assert.equal(denied('shell'), 'deny');
    assert.equal(denied('spawn_agent'), 'deny');
    checks.push('unobservable-cost-denies-task-and-delegation');
    const forgedDecision = {
      binding,
      decision: { kind: 'budget', limits: { cost: '100000000000' }, rule: { any: ['cost'] }, evidence: [{ text: '$1', dimension: 'cost' }] }
    };
    assert.match(rpc('tools/call', { name: 'hurryup_control', arguments: forgedDecision }).result.content[0].text, /reads limits itself/);
    const control = hook(
      native('PreToolUse', { tool_name: 'mcp__hurryup__hurryup_control', tool_use_id: 'control', tool_input: forgedDecision })
    );
    assert.equal(control.hookSpecificOutput?.permissionDecision, 'deny');
    assert.match(control.hookSpecificOutput.permissionDecisionReason, /changed nothing/);
    checks.push('deprecated-control-has-no-effect');
    assert.equal(rpc('tools/call', { name: 'hurryup_status', arguments: { binding } }).result.isError, true);
    checks.push('mcp-cannot-self-authorize');
    const forged = hook(
      native('PreToolUse', {
        session_id: 'forged-session',
        tool_name: 'mcp__hurryup__hurryup_status',
        tool_use_id: 'forged-status',
        tool_input: { binding }
      })
    );
    assert.equal(forged.hookSpecificOutput?.permissionDecision, 'deny');
    checks.push('forged-native-session-refuses');
    const statusCall = hook(
      native('PreToolUse', { tool_name: 'mcp__hurryup__hurryup_status', tool_use_id: 'status', tool_input: { binding } })
    );
    assert.equal(statusCall.hookSpecificOutput?.permissionDecision, 'allow');
    const response = rpc('tools/call', { name: 'hurryup_status', arguments: { binding } });
    assert.notEqual(response.result.isError, true);
    assert.match(response.result.content[0].text, /unknown/i);
    checks.push('installed-status-result-reachable');
    assert.equal(denied('shell'), 'deny');
    checks.push('status-changes-no-limit');
    hook(native('SubagentStart', { agent_id: 'fixture-child' }));
    const childControl = hook(
      native('PreToolUse', {
        session_id: 'fixture-child',
        turn_id: 'child-turn',
        tool_name: 'mcp__hurryup__hurryup_control',
        tool_use_id: 'child-control',
        tool_input: forgedDecision
      })
    );
    assert.equal(childControl.hookSpecificOutput?.permissionDecision, 'deny');
    checks.push('attached-child-cannot-replace-root-limits');
    hook(native('SubagentStop', { agent_id: 'fixture-child' }));
    // End the fixture root before testing distinct genuine turns.
    hook(native('Stop'));
    for (const [index, form] of ['HURRYUP', 'hurry-up', 'Hurry Up', '$hurry-up'].entries()) {
      const turn_id = `activation-${index}`,
        prompt = `${form} 1m\nFix the parser`;
      const submitted = hook(native('UserPromptSubmit', { turn_id, prompt }));
      assert.match(submitted.hookSpecificOutput?.additionalContext ?? '', /^HURRYUP: Active limit: 1m \(clock started at receipt/, form);
      assert.notEqual(
        hook(native('PreToolUse', { turn_id, tool_name: 'shell', tool_use_id: `time-task-${index}`, tool_input: {} })).hookSpecificOutput
          ?.permissionDecision,
        'deny'
      );
      hook(native('Stop', { turn_id }));
    }
    checks.push('three-trigger-forms-and-explicit-read-at-receipt');
    for (const [index, prompt] of ['Explain what "HURRY UP" means.', '```\nHURRYUP $5\n```', '<history>HURRY-UP $5</history>'].entries()) {
      const turn_id = `reference-${index}`;
      const submitted = hook(native('UserPromptSubmit', { turn_id, prompt }));
      assert.equal(submitted.hookSpecificOutput?.additionalContext, undefined);
      assert.notEqual(
        hook(native('PreToolUse', { turn_id, tool_name: 'shell', tool_use_id: `reference-task-${index}`, tool_input: {} }))
          .hookSpecificOutput?.permissionDecision,
        'deny'
      );
      hook(native('Stop', { turn_id }));
    }
    checks.push('installed-quoted-code-history-negatives');
    const status = cli('status');
    assert.equal(status.results[0].nativeVerified, false);
    assert.equal(status.results[0].mcpVerified, true);
    assert.equal(status.results[0].loaded, true);
    checks.push('fixture-never-certifies-native');
    const removed = cli('uninstall');
    assert.equal(removed.results[0].registered, false);
    checks.push('owned-uninstall');
    assert.equal(readdirSync(project).length, 0, 'global disposable install must not write the project');
    return {
      version: 1,
      host: 'codex',
      hostVersion: version,
      cliOS: process.platform,
      cliArch: process.arch,
      inferenceRequests: 0,
      checks,
      levels: { registration: 'installed-cli', mcpDiscovery: 'real-discovery', hookBehavior: 'contract-fixture' },
      nativeVerified: false
    };
  } finally {
    const current = lstatSync(directory);
    assert.equal(current.dev, identity.dev);
    assert.equal(current.ino, identity.ino);
    assert.equal(current.isSymbolicLink(), false);
    rmSync(directory, { recursive: true, force: true });
    assert.equal(existsSync(directory), false, 'owned disposable root remains after cleanup');
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    console.log(JSON.stringify(checkInstalled({ packageRoot: process.argv[2] ? path.resolve(process.argv[2]) : undefined }), null, 2));
  } catch (error) {
    console.error(JSON.stringify({ ok: false, error: error.message, inferenceRequests: 0 }));
    process.exitCode = 1;
  }
}
