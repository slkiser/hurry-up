import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { HOSTS, t3Profiles, t3States } from '../integrations/registry.mjs';
import { check } from '../src/value.mjs';
import { sessionLauncher } from './launcher.mjs';
import { home, safePath, sharedFilePath } from '../src/store.mjs';
import { readFileSync, existsSync, realpathSync } from 'node:fs';
import { parse as parseJsonc } from 'jsonc-parser';
import { parse as parseToml } from 'smol-toml';

import { locations, profilePaths, hookEdits, quote } from '../integrations/registration.mjs';
export { locations, quote };
const canonicalRoot = root => (existsSync(root) ? realpathSync(root) : resolve(root));
export function targets(host, scope, options = {}, env = process.env) {
  const errors = [];
  const profiles = host === 'all' && scope === 'global' ? t3Profiles(env, errors) : [];
  const found = new Map();
  for (const h of host === 'all' ? HOSTS : [host]) {
    for (const candidate of [{ host: h, ...options }, ...profiles.filter(p => p.host === h)]) {
      const t3 = profiles.includes(candidate);
      const profile = { ...candidate, scope };
      let root, key;
      try {
        root = locations(profile, env).root;
        key = h + '-' + canonicalRoot(root);
      } catch (error) {
        const raw = profilePaths(profile, env).root;
        found.set(h + '-error-' + raw, { root: raw, t3, options: candidate, error });
        continue;
      }
      // Several app-servers can read the same physical hooks through distinct
      // runtime homes. Keep their approval paths, executables and aliases.
      const runtime = profilePaths(profile, env).root;
      const homes =
        h === 'codex' && scope === 'global'
          ? [...new Set([runtime, candidate.shadowHomePath].filter(Boolean))].map(home => ({
              home,
              executable: candidate.executable || 'codex'
            }))
          : [];
      const prior = found.get(key);
      if (prior) {
        prior.t3 ||= t3;
        if (candidate.alias) prior.options.aliases = [...new Set([...(prior.options.aliases ?? []), candidate.alias])];
        for (const item of homes)
          if (!prior.options.runtimeHomes.some(p => p.home === item.home && p.executable === item.executable))
            prior.options.runtimeHomes.push(item);
        // CLAUDE_CONFIG_DIR changes the MCP location even when it names the default hooks directory.
        if (h === 'claude') {
          const userMcp = prior.options.userMcp || (!prior.options.hostHome && !env.CLAUDE_CONFIG_DIR);
          if (Boolean(userMcp) !== Boolean(candidate.userMcp)) {
            prior.options.userMcp = true;
            prior.options.includeProfileMcp = true;
          }
        }
        if (candidate.executable) prior.options.executable ??= candidate.executable;
      } else {
        const { alias, ...selected } = candidate;
        if (alias) selected.aliases = [alias];
        if (homes.length) selected.runtimeHomes = homes;
        found.set(key, { root, t3, options: selected });
      }
    }
  }
  return [...found.values(), ...errors];
}

// Recognize a legacy installation before adding a second set of hooks. Claude Code lists a plugin
// as "<plugin>@<marketplace>": true or false under enabledPlugins in the user's settings.json, then a project's settings.json
// and settings.local.json, the last one that names it deciding; Codex as [plugins."<plugin>@<marketplace>"] in the user's
// config.toml, whose enabled (when it has none, [plugins._default] enabled, from 0.163.0) decides. A project installation
// runs where the user's plugin runs too. null when it is not enabled there.
export function pluginEnabled(o, env = process.env) {
  const { root } = locations(o, env),
    user = o.scope === 'global' ? root : locations({ ...o, scope: 'global', hostHome: undefined }, env).root;
  const ours = name => /^hurry-up@[a-zA-Z0-9._-]+$/.test(name);
  if (o.host === 'claude') {
    // Each "hurry-up@<marketplace>" is a plugin of its own; any one left enabled counts.
    const found = new Map();
    for (const file of new Set([join(user, 'settings.json'), join(root, 'settings.json'), join(root, 'settings.local.json')])) {
      let plugins;
      try {
        plugins = parseJsonc(readFileSync(file, 'utf8'))?.enabledPlugins;
      } catch {
        continue;
      }
      for (const key of Object.keys(plugins && typeof plugins === 'object' ? plugins : {}))
        if (ours(key) && typeof plugins[key] === 'boolean') found.set(key, plugins[key] ? { file, key } : null);
    }
    return [...found.values()].find(Boolean) ?? null;
  }
  if (o.host === 'codex') {
    const file = join(user, 'config.toml');
    let plugins;
    try {
      plugins = parseToml(readFileSync(file, 'utf8')).plugins;
    } catch {
      return null;
    }
    const key = Object.keys(plugins && typeof plugins === 'object' ? plugins : {}).find(
      name => ours(name) && (plugins[name]?.enabled ?? plugins._default?.enabled) !== false
    );
    if (key) return { file, key };
  }
  return null;
}
const file = (file, content) => ({ kind: 'file', file, content });
const json = (file, path, value) => ({ kind: 'json', file, path, value });
const psQuote = value => `'${value.replaceAll("'", "''")}'`;

export function recipe(o, install, payload, env = process.env, node = process.execPath) {
  const { root, user, project } = locations(o, env),
    edits = [];
  const source = name => pathToFileURL(join(payload, 'integrations', name)).href;
  const configFile = join(install, 'installation.json');
  const cfg = JSON.stringify(configFile);
  if (['codex', 'claude'].includes(o.host)) {
    edits.push(...hookEdits(o.host, root, payload, configFile, node, o.host === 'codex'));
    if (o.mcp) {
      const server = { command: process.execPath, args: [join(payload, 'integrations', 'control.mjs'), configFile] };
      if (o.host === 'codex') {
        const block = `\n# Hurry Up managed MCP server\n[mcp_servers.hurryup]\ncommand = ${JSON.stringify(server.command)}\nargs = ${JSON.stringify(server.args)}\n# End Hurry Up managed MCP server\n`;
        edits.push({ kind: 'toml', file: join(root, 'config.toml'), path: ['mcp_servers', 'hurryup'], value: server, block });
      } else {
        const mcp =
          o.scope === 'project'
            ? join(project, '.mcp.json')
            : !o.userMcp && (o.hostHome || env.CLAUDE_CONFIG_DIR)
              ? join(root, '.claude.json')
              : join(user, '.claude.json');
        const files = new Set([mcp]);
        if (o.includeProfileMcp) files.add(join(root, '.claude.json'));
        for (const path of files) edits.push(json(path, ['mcpServers', 'hurryup'], { type: 'stdio', ...server }));
      }
    }
  } else if (o.host === 'grok') {
    // Grok Build reads every ~/.grok/hooks/*.json (a project's .grok/hooks/*.json once the folder is trusted): this file is
    // Hurry Up's alone. Its MCP server is registered in the same scope's config.toml under its own name, so it never collides
    // with the Claude Code server Grok also loads from ~/.claude.json.
    const entry = join(payload, 'integrations', 'entry.mjs');
    const command =
      process.platform === 'win32'
        ? `"${process.execPath}" "${entry}" "${configFile}"`
        : `${quote(process.execPath)} ${quote(entry)} ${quote(configFile)}`;
    const events = [
      'UserPromptSubmit',
      'PreToolUse',
      'PostToolUse',
      'PostToolUseFailure',
      'SubagentStart',
      'SubagentStop',
      'Stop',
      'StopFailure',
      'StopCancelled',
      'SessionEnd'
    ];
    edits.push(
      file(
        join(root, 'hooks', 'hurry-up.json'),
        JSON.stringify(
          { hooks: Object.fromEntries(events.map(name => [name, [{ hooks: [{ type: 'command', command, timeout: 10 }] }]])) },
          null,
          2
        ) + '\n'
      )
    );
    if (o.mcp) {
      const server = { command: process.execPath, args: [join(payload, 'integrations', 'control.mjs'), configFile] };
      const block = `\n# Hurry Up managed MCP server\n[mcp_servers.hurryup-grok]\ncommand = ${JSON.stringify(server.command)}\nargs = ${JSON.stringify(server.args)}\n# End Hurry Up managed MCP server\n`;
      edits.push({ kind: 'toml', file: join(root, 'config.toml'), path: ['mcp_servers', 'hurryup-grok'], value: server, block });
    }
  } else if (o.host === 'antigravity') {
    edits.push(...hookEdits(o.host, root, payload, configFile, node, o.host === 'codex'));
    if (o.mcp) {
      const server = { command: process.execPath, args: [join(payload, 'integrations', 'control.mjs'), '--static'] };
      const mcp = sharedFilePath(join(root, 'mcp_config.json'));
      edits.push({ ...json(mcp, ['mcpServers', 'hurryup-antigravity'], server), sharedMcp: true });
    }
  } else if (o.host === 'copilot') {
    // GitHub Copilot CLI reads ~/.copilot/hooks/*.json (global) and <project>/.github/hooks/*.json (project) with version: 1,
    // separate bash/powershell commands, and timeoutSec. CamelCase stdin payloads omit the event name, so each command names it.
    const entry = join(payload, 'integrations', 'entry.mjs');
    const bash = name => `${quote(process.execPath)} ${quote(entry)} ${quote(configFile)} ${name}`;
    const powershell = name => `& ${psQuote(process.execPath)} ${psQuote(entry)} ${psQuote(configFile)} ${name}`;
    const events = [
      'userPromptSubmitted',
      'preToolUse',
      'postToolUse',
      'postToolUseFailure',
      'subagentStart',
      'subagentStop',
      'agentStop',
      'sessionEnd'
    ];
    edits.push(
      file(
        join(root, 'hooks', 'hurry-up.json'),
        JSON.stringify(
          {
            version: 1,
            hooks: Object.fromEntries(
              events.map(name => [name, [{ type: 'command', bash: bash(name), powershell: powershell(name), timeoutSec: 10 }]])
            )
          },
          null,
          2
        ) + '\n'
      )
    );
    if (o.mcp) {
      const server = {
        type: 'local',
        command: process.execPath,
        args: [join(payload, 'integrations', 'control.mjs'), configFile],
        tools: ['*']
      };
      edits.push(json(join(root, o.scope === 'project' ? 'mcp.json' : 'mcp-config.json'), ['mcpServers', 'hurryup-copilot'], server));
    }
  } else if (o.host === 'cursor') {
    // Cursor / Grok Build Agents Window reads a single ~/.cursor/hooks.json (global) or <project>/.cursor/hooks.json (project)
    // with version: 1 and flat per-event command arrays. Use json-array edits with an initial version: 1 seed so pre-existing
    // user hooks are preserved on both install and uninstall.
    const entry = join(payload, 'integrations', 'entry.mjs');
    const command = name =>
      process.platform === 'win32'
        ? `& ${psQuote(process.execPath)} ${psQuote(entry)} ${psQuote(configFile)} ${name}`
        : `${quote(process.execPath)} ${quote(entry)} ${quote(configFile)} ${name}`;
    const hooksPath = join(root, 'hooks.json');
    const initial = '{\n  "version": 1\n}\n';
    const events = [
      'beforeSubmitPrompt',
      'preToolUse',
      'beforeShellExecution',
      'beforeMCPExecution',
      'postToolUse',
      'postToolUseFailure',
      'subagentStart',
      'subagentStop',
      'stop',
      'sessionEnd'
    ];
    for (const name of events) {
      const handler = { command: command(name), timeout: 10, ...(name === 'stop' ? { loop_limit: 60 } : {}) };
      edits.push({ kind: 'json-array', file: hooksPath, path: ['hooks', name], value: handler, initial });
    }
    if (o.mcp) {
      const server = { command: process.execPath, args: [join(payload, 'integrations', 'control.mjs'), configFile] };
      edits.push(json(join(root, 'mcp.json'), ['mcpServers', 'hurryup-cursor'], server));
    }
  } else if (o.host === 'opencode') {
    // One file for both majors: OpenCode 1.x runs the default export's server(input), OpenCode 2 its setup(ctx). It imports no
    // host package (1.x's plugin tool() helper returns its argument).
    edits.push(
      file(
        join(root, 'plugins', 'hurry-up.js'),
        `import { createPlugin, setupPlugin } from ${JSON.stringify(source('opencode.mjs'))};\nexport default { id: 'hurry-up', server: input => createPlugin(input, ${cfg}, value => value), setup: ctx => setupPlugin(ctx, ${cfg}) };\n`
      )
    );
  } else if (o.host === 'pi') {
    edits.push(
      file(
        join(root, 'extensions', 'hurry-up.js'),
        `import { extension } from ${JSON.stringify(source('pi.mjs'))};\nexport default pi => extension(pi, ${cfg});\n`
      )
    );
  }
  if (o.activation !== 'automatic') {
    let skillRoot = o.host === 'codex' ? join(o.scope === 'global' ? user : project, '.agents', 'skills') : join(root, 'skills');
    // T3 can link the account's skills directory too. Record a single path for skill ownership and handoff.
    if (o.host === 'antigravity' && existsSync(skillRoot)) skillRoot = realpathSync(safePath(skillRoot, false, { directoryLink: true }));
    // `pnpm dlx skills add slkiser/hurry-up` can install the same skill here too (see sharedSkill in lifecycle.mjs).
    for (const name of ['hurry-up', 'persist'])
      edits.push({
        ...file(join(skillRoot, name, 'SKILL.md'), readFileSync(new URL(`../skills/${name}/SKILL.md`, import.meta.url), 'utf8')),
        skill: true
      });
  }
  edits.push({ ...file(join(user, '.hurry-up', 'bin', 'hurry-up.mjs'), sessionLauncher(home(env))), launcher: true });
  const protectedFiles = t3States(env).map(state => canonicalRoot(join(state, 'settings.json')));
  check(!edits.some(e => protectedFiles.includes(canonicalRoot(e.file))), 'path', 'Hurry Up cannot install into T3 Code settings.');
  return edits;
}
