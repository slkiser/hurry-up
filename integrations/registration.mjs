import { join, resolve, dirname, basename } from 'node:path';
import { homedir } from 'node:os';
import { lstatSync } from 'node:fs';
import { sharedFilePath } from '../src/store.mjs';
import { verifyPayload } from './codex-generation.mjs';
import { hash } from '../src/value.mjs';

export function profilePaths(o, env) {
  const user = resolve(env.HOME || env.USERPROFILE || homedir()),
    project = resolve(o.project || process.cwd());
  const global = o.scope === 'global';
  const roots = {
    codex: global ? env.CODEX_HOME || join(user, '.codex') : join(project, '.codex'),
    claude: global ? env.CLAUDE_CONFIG_DIR || join(user, '.claude') : join(project, '.claude'),
    opencode: global
      ? env.OPENCODE_CONFIG_DIR || join(env.XDG_CONFIG_HOME || join(user, '.config'), 'opencode')
      : join(project, '.opencode'),
    pi: global ? env.PI_CODING_AGENT_DIR || join(user, '.pi', 'agent') : join(project, '.pi'),
    grok: global ? env.GROK_HOME || join(user, '.grok') : join(project, '.grok'),
    antigravity: global ? join(env.GEMINI_HOME || join(user, '.gemini'), 'config') : join(project, '.agents'),
    copilot: global ? env.COPILOT_HOME || join(user, '.copilot') : join(project, '.github'),
    cursor: global ? env.CURSOR_HOME || join(user, '.cursor') : join(project, '.cursor')
  };
  return { user, project, root: resolve(o.hostHome || roots[o.host]) };
}
export function locations(o, env = process.env) {
  let { user, project, root } = profilePaths(o, env);
  if (o.scope === 'global' && o.host === 'codex') {
    // T3's shadow CODEX_HOME links hooks back to the shared profile. Never replace the link.
    const hooks = join(root, 'hooks.json');
    if (lstatSync(hooks, { throwIfNoEntry: false })?.isSymbolicLink()) {
      const shared = sharedFilePath(hooks);
      if (basename(shared) === 'hooks.json') root = dirname(shared);
    }
  }
  return { user, project, root };
}
export function identity(o, env) {
  const loc = locations(o, env),
    key = { host: o.host, scope: o.scope, root: loc.root, project: o.scope === 'project' ? loc.project : null };
  return { ...key, id: hash(key).slice(0, 24) };
}

export function checkPayload(receipt) {
  try {
    verifyPayload(receipt.payload, receipt.payloadFiles, receipt.payloadHash);
    return true;
  } catch {
    return false;
  }
}
export const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
export function hookEdits(host, root, payload, configFile, node = process.execPath, bootstrap = false) {
  const edits = [];
  if (host === 'antigravity') {
    // Antigravity CLI reads every hooks.json entry under its own name: ~/.gemini/config/hooks.json, or a workspace's
    // .agents/hooks.json. Its hook input does not name the event, so each command names it (entry.mjs).
    const entry = join(payload, 'integrations', 'entry.mjs');
    const command = name =>
      process.platform === 'win32'
        ? `"${node}" "${entry}" "${configFile}" ${name}`
        : `${quote(node)} ${quote(entry)} ${quote(configFile)} ${name}`;
    const handler = name => ({ type: 'command', command: command(name), timeout: 10 });
    edits.push({
      kind: 'json',
      file: join(root, 'hooks.json'),
      path: ['hurry-up'],
      value: {
        PreInvocation: [handler('PreInvocation')],
        PreToolUse: [{ matcher: '*', hooks: [handler('PreToolUse')] }],
        Stop: [handler('Stop')]
      }
    });
  } else {
    const entry = join(payload, 'integrations', 'entry.mjs');
    const args = host === 'codex' && bootstrap ? [node, join(dirname(configFile), 'codex-hook.mjs')] : [node, entry, configFile];
    const command = args.map(quote).join(' ');
    const commandWindows = args.map(arg => `"${arg}"`).join(' ');
    const hooksPath = join(root, host === 'codex' ? 'hooks.json' : 'settings.json');
    for (const name of [
      'UserPromptSubmit',
      'PreToolUse',
      'PostToolUse',
      ...(host === 'claude' ? ['PostToolUseFailure'] : []),
      'SubagentStart',
      'SubagentStop',
      'Stop',
      'SessionEnd'
    ]) {
      const handler = {
        type: 'command',
        command: process.platform === 'win32' && host === 'claude' ? commandWindows : command,
        timeout: 10
      };
      if (host === 'codex') handler.commandWindows = commandWindows;
      edits.push({ kind: 'json-array', file: hooksPath, path: ['hooks', name], value: { hooks: [handler] } });
    }
  }
  return edits;
}
