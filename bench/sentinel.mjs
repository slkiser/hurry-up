import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { directory, token } from './util.mjs';
import { environment } from './workspace.mjs';
import { configureHost } from './hosts.mjs';
import { launch, alive } from './process.mjs';
import { gateway } from './gateway.mjs';

// A native idle control process is evidence of targeted process isolation, not another coding task.
export async function startSentinel(host, executable, cell, route, limits, cli) {
  const root = directory(path.join(cell.root, 'sentinel'));
  const env = environment(root);
  const work = directory(path.join(root, 'work'));
  const gate = await gateway({ route, secret: '', limits: { ...limits, requestsPerCell: 0 } });
  cell.listener(gate.port);
  configureHost(host, { env, workspace: work, route, gateway: gate, limits, cli });
  const specs = {
    codex: { args: ['app-server'], kind: 'rpc' },
    claude: { args: ['--print', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json'], kind: 'claude' },
    opencode: { args: ['serve', '--hostname', '127.0.0.1', '--port', '0'], kind: 'http' },
    pi: { args: ['--mode', 'rpc', '--provider', 'bench', '--model', route.model], kind: 'pi' },
    grok: { args: ['agent', '--always-approve', 'stdio'], kind: 'acp' }
  };
  // OpenCode 2's serve is its v2 API; its ACP server answers the same idle checks as the other ACP hosts.
  if (host === 'opencode' && Number.parseInt(cli?.version, 10) >= 2) specs.opencode = { args: ['acp'], kind: 'acp' };
  const spec = specs[host];
  let output = '';
  const child = launch(executable, spec.args, {
    cwd: work,
    env,
    wallMs: limits.cellWallMs + 30000,
    keepOpen: true,
    onSpawn: r => cell.process(r),
    onData: (s, ch) => {
      if (ch === 'stdout') output += s;
    },
    maxBytes: 1024 * 1024
  });
  let seq = 0;
  async function ping() {
    if (!child.record || !alive(child.record)) return false;
    const id = 'sentinel-' + ++seq + '-' + token().slice(0, 8);
    const start = output.length;
    if (spec.kind === 'http') {
      const match = output.match(/https?:\/\/127\.0\.0\.1:(\d+)/);
      if (!match) return false;
      const port = Number(match[1]);
      if (!cell.journal.listeners.some(x => x.port === port)) cell.listener(port);
      try {
        const r = await fetch(`http://127.0.0.1:${port}/global/health`, { signal: AbortSignal.timeout(2000) });
        return r.ok;
      } catch {
        return false;
      }
    }
    let request;
    if (spec.kind === 'pi') request = { id, type: 'get_state' };
    else if (spec.kind === 'claude')
      request = {
        type: 'control_request',
        request_id: id,
        request: { subtype: seq === 1 ? 'initialize' : 'set_permission_mode', ...(seq === 1 ? {} : { mode: 'acceptEdits' }) }
      };
    else if (spec.kind === 'rpc')
      request = {
        id,
        method: seq === 1 ? 'initialize' : 'thread/list',
        params: seq === 1 ? { clientInfo: { name: 'hurry-up-bench', version: '1' } } : { limit: 1 }
      };
    else
      request = {
        jsonrpc: '2.0',
        id,
        method: seq === 1 ? 'initialize' : 'session/list',
        params: seq === 1 ? { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'hurry-up-bench', version: '1' } } : {}
      };
    child.child.stdin.write(JSON.stringify(request) + '\n');
    for (let i = 0; i < 40; i++) {
      await delay(50);
      if (output.slice(start).includes(id)) return true;
      if (!alive(child.record)) return false;
    }
    return false;
  }
  for (let i = 0; i < 30 && !child.record; i++) await delay(20);
  if (spec.kind === 'http') await delay(500);
  const before = await ping();
  return {
    before,
    inference: false,
    async observe() {
      return { before, after: alive(child.record), responsive: await ping(), inference: false };
    },
    async close() {
      await child.stop();
      await child.result;
      await gate.close();
    }
  };
}
