#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { join, basename } from 'node:path';
import { execFileSync } from 'node:child_process';
import { read, Store } from '../src/store.mjs';
import { CONTROL_NAME, STATUS_NAME, CLOCK_NAME, CLOCK_DESCRIPTION, STATUS_DESCRIPTION, CONTROL_DEPRECATED } from '../src/semantic.mjs';
import { check, hash, safeError } from '../src/value.mjs';

/** MCP is a read-only completion channel. The tool list is static, so the descriptions say when to call; PreToolUse answers a
 * call with no effect (the deprecated control tool, status without a budget) with a denial before this server sees it. */
// Grok Build also starts the MCP servers in ~/.claude.json ([compat.claude] mcps): it launches them itself and names its
// session in GROK_SESSION_ID. Hurry Up's Claude Code server lists no tools there and no call does anything. The variable alone
// is not enough (a Claude Code started from a Grok hook inherits it with GROK_HOOK_EVENT): the server's own launcher must be
// Grok, or, where the launcher cannot be read, the variable must not come with Grok's hook or Claude Code's markers.
export const FOREIGN_HOST_TEXT = "Hurry Up isn't installed for this CLI, so no limit is enforced here. This call changed nothing.";
export function foreignLauncher(installation, env = process.env, parent = parentCommand()) {
  if (installation?.host !== 'claude' || !env.GROK_SESSION_ID) return false;
  if (typeof parent === 'string' && parent) return /grok/i.test(basename(parent));
  return !env.GROK_HOOK_EVENT && env.CLAUDECODE !== '1';
}
function parentCommand() {
  if (process.platform === 'win32') return null;
  try {
    return execFileSync('/bin/ps', ['-o', 'comm=', '-p', String(process.ppid)], { encoding: 'utf8', timeout: 3000 }).trim() || null;
  } catch {
    return null;
  }
}
const READ_ONLY = Object.freeze({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
export function respond(request, installation, { foreign = false } = {}) {
  if (!Object.hasOwn(request, 'id')) return null;
  try {
    let result;
    if (request.method === 'initialize')
      result = { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'hurryup', version: '0.1.0' } };
    else if (request.method === 'ping') result = {};
    else if (foreign && request.method === 'tools/list') result = { tools: [] };
    else if (foreign && request.method === 'tools/call')
      result = { content: [{ type: 'text', text: typeof foreign === 'string' ? foreign : FOREIGN_HOST_TEXT }] };
    else if (request.method === 'tools/list')
      result = {
        // Codex needs readOnlyHint for unattended calls (codex exec).
        tools: [
          [STATUS_NAME, STATUS_DESCRIPTION],
          [CLOCK_NAME, CLOCK_DESCRIPTION]
        ].map(([name, description]) => ({
          name,
          description,
          inputSchema: {
            type: 'object',
            required: ['binding'],
            additionalProperties: false,
            properties: { binding: { type: 'string' } }
          },
          annotations: READ_ONLY
        }))
      };
    else if (request.method === 'tools/call') {
      check(installation.runtimeDirectory !== null, 'control-binding', 'Antigravity must answer this call through the Hurry Up hook.');
      const { name, arguments: args } = request.params ?? {};
      // Kept for one release: Hurry Up reads limits itself, so a control call changes nothing.
      if (name === CONTROL_NAME)
        return { jsonrpc: '2.0', id: request.id, result: { content: [{ type: 'text', text: CONTROL_DEPRECATED }] } };
      check((name === STATUS_NAME || name === CLOCK_NAME) && typeof args?.binding === 'string', 'control', 'Invalid Hurry Up status call.');
      const saved = new Store(join(installation.runtimeDirectory, 'control-results')).read({ binding: args.binding, tool: name });
      check(
        saved?.inputHash === hash(args),
        'control-binding',
        'This call was not authorized by the current native root hook. Verify that hooks are loaded and trusted.'
      );
      const age = Date.now() - saved.at;
      check(
        age >= 0 && age < 60000,
        'control-expired',
        'This Hurry Up answer expired. Run hurry-up clock or hurry-up status --current again through the current hook.'
      );
      result = { content: [{ type: 'text', text: saved.text }] };
    } else return { jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Unknown MCP method' } };
    return { jsonrpc: '2.0', id: request.id, result };
  } catch (error) {
    return { jsonrpc: '2.0', id: request.id, result: { isError: true, content: [{ type: 'text', text: safeError(error) }] } };
  }
}
// The MCP server over stdin and stdout. foreign: true, or the text a call answers, when this server lists no tools.
export async function serve(installation, { foreign = foreignLauncher(installation) } = {}) {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.length > 1024 * 1024) {
      process.exitCode = 1;
      break;
    }
    try {
      const result = respond(JSON.parse(line), installation, { foreign });
      if (result) process.stdout.write(JSON.stringify(result) + '\n');
    } catch {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } }) + '\n');
    }
  }
}
if (process.argv[1] && import.meta.url === (await import('node:url')).pathToFileURL(process.argv[1]).href)
  await serve(process.argv[2] === '--static' ? { host: 'antigravity', runtimeDirectory: null } : JSON.parse(read(process.argv[2])));
