import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { offlineCommand } from '../bench/process.mjs';
import { inspectHost } from '../bench/hosts.mjs';
import { temporary } from './bench-helpers.mjs';

test('offline inspection command denies all network on macOS and is a passthrough elsewhere', () => {
  assert.deepEqual(offlineCommand('/bin/cli', ['--version'], 'darwin'), {
    executable: '/usr/bin/sandbox-exec',
    args: ['-p', '(version 1) (allow default) (deny network*)', '/bin/cli', '--version'],
    confined: true
  });
  assert.deepEqual(offlineCommand('/x/tool.mjs', ['--help'], 'darwin').args.slice(2), [process.execPath, '/x/tool.mjs', '--help']);
  assert.deepEqual(offlineCommand('/bin/cli', ['--version'], 'linux'), { executable: '/bin/cli', args: ['--version'], confined: false });
});

test('CLI inspection cannot reach the network on macOS', { skip: process.platform !== 'darwin' && 'macOS sandbox-exec only' }, async t => {
  const root = temporary(t),
    hits = [],
    server = http.createServer((req, res) => {
      hits.push(req.url);
      res.end('ok');
    });
  server.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  t.after(
    () =>
      new Promise(r => {
        server.closeAllConnections();
        server.close(r);
      })
  );
  const log = path.join(root, 'inspect.json'),
    file = path.join(root, 'pi-fixture.mjs');
  fs.writeFileSync(
    file,
    `#!/usr/bin/env node
import fs from 'node:fs';import path from 'node:path';
let reached=false;try{await fetch('http://127.0.0.1:${server.address().port}/update-check');reached=true;}catch{}
fs.appendFileSync(${JSON.stringify(log)},JSON.stringify({args:process.argv.slice(2),reached})+'\\n');
console.log(process.argv.includes('--version')?'0.84.4':'usage: pi');
`,
    { mode: 0o700 }
  );
  const inspected = await inspectHost('pi', { executable: file, expectedVersion: '0.84.4' });
  assert.equal(inspected.status, 'available');
  assert.equal(inspected.version, '0.84.4');
  assert.deepEqual(hits, []);
  const rows = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(rows.length, 2);
  for (const r of rows) {
    assert.equal(r.reached, false);
  }
});
