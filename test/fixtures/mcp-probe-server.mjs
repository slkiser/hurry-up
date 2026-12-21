// A minimal stdio MCP server with one tool, used as a positive control: it shows the host under test loaded the same MCP
// configuration file that a Hurry Up server is registered in, so "no Hurry Up tools listed" is not vacuous.
import { createInterface } from 'node:readline';
const send = m => process.stdout.write(JSON.stringify(m) + '\n');
createInterface({ input: process.stdin }).on('line', line => {
  let m;
  try {
    m = JSON.parse(line);
  } catch {
    return;
  }
  if (m.id === undefined) return;
  if (m.method === 'initialize')
    send({
      jsonrpc: '2.0',
      id: m.id,
      result: {
        protocolVersion: m.params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'fixture-probe', version: '1' }
      }
    });
  else if (m.method === 'tools/list')
    send({
      jsonrpc: '2.0',
      id: m.id,
      result: {
        tools: [{ name: 'fixture_probe_tool', description: 'Fixture probe tool.', inputSchema: { type: 'object', properties: {} } }]
      }
    });
  else send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Method not found' } });
});
